// Wave 5 Stage 2-02 Comprehensive Verification Suite:
// Verifies BrowserLane cross-lane synergy wiring & multi-tab speed fixes:
// 1. Managed CDP downloads -> real local disk verification (dshDownloadTracker.verifyLocalDownloadFile) + onVerifiedDownload -> ArtifactBridge
// 2. list_windows (annotateWindows) + probeTabWebMcp: zero Accessibility.getFullAXTree calls during list_windows, cached read-only WebMCP probe
// 3. ActiveModalRelay shouldSuppressBrowserBringToFront focus mutex across bringTabToFront / focusTabByKey / reveal / activate_window
// 4. focusTabByKey(tabKey) security boundaries (existing-tab-only, session/browser/auth isolation, DSH.focusTab / Target.activateTarget / Page.bringToFront)
// 5. onBrowserEffect sanitized zero-plaintext callback + L2 CrossLaneLoopGuard A<->B ping-pong circuit breaker integration
// 6. Real headless Chromium E2E against local loopback HTTP server (zero external network, zero third-party deps)
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrowserLane } from '../mcp/browser.mjs';
import { createArtifactBridge, ARTIFACT_REF_PREFIX } from '../mcp/artifact-bridge.mjs';
import { createActiveModalRelay } from '../mcp/os-dialog-relay.mjs';
import { createCrossLaneLoopGuard, CROSS_LANE_LOOP_BREAKER_CODE } from '../mcp/cross-lane-guard.mjs';
import { scaleTimeout } from './wave6/telemetry.mjs';

const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-w5-browser-synergy-'));
const results = {};

try {
  // ==========================================================================
  // 1. Managed CDP Download Disk Verification + onVerifiedDownload + ArtifactBridge
  // ==========================================================================
  {
    const dlDir = path.join(tempRoot, 'cdp-downloads');
    const outsideDir = path.join(tempRoot, 'outside-downloads');
    const controlDir = path.join(tempRoot, 'control-dir');
    await mkdir(dlDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(controlDir, { recursive: true });

    const legitCsv = path.join(dlDir, 'q4_report.csv');
    const crdownload = path.join(dlDir, 'partial.csv.crdownload');
    const tmpFile = path.join(dlDir, 'partial.tmp');
    const partFile = path.join(dlDir, 'partial.part');
    const exeFile = path.join(dlDir, 'installer.exe');
    const ps1File = path.join(dlDir, 'script.ps1');
    const outsideFile = path.join(outsideDir, 'leak.csv');
    const symlinkTarget = path.join(dlDir, 'sym_report.csv');
    const toctouFile = path.join(dlDir, 'toctou.csv');
    const extLegitFile = path.join(dlDir, 'ext_invoice.pdf');

    await writeFile(legitCsv, 'colA,colB\n1,2\n', 'utf8');
    await writeFile(crdownload, 'incomplete', 'utf8');
    await writeFile(tmpFile, 'tmp', 'utf8');
    await writeFile(partFile, 'part', 'utf8');
    await writeFile(exeFile, 'MZ-fake', 'utf8');
    await writeFile(ps1File, 'Write-Host hi', 'utf8');
    await writeFile(outsideFile, 'outside-data', 'utf8');
    await writeFile(symlinkTarget, 'sym-data', 'utf8');
    await writeFile(toctouFile, 'initial-bytes', 'utf8');
    await writeFile(extLegitFile, '%PDF-1.4 fake', 'utf8');

    const bridge = createArtifactBridge({ controlDir, allowedRoots: [dlDir] });
    const lane = new BrowserLane({
      env: { ...process.env, WCU_BROWSER_LANE: 'off', WCU_BROWSER_DOWNLOADS: dlDir },
    });

    const verifiedCallbacks = [];
    const registeredArtifacts = [];
    lane.onVerifiedDownload = rec => {
      verifiedCallbacks.push(rec);
      const art = bridge.registerArtifact({
        filePath: rec.verifiedPath,
        sourceLane: rec.sourceLane,
        origin: rec.origin,
        cdpGuid: rec.cdpGuid,
        chromeDownloadId: rec.chromeDownloadId,
        sessionId: rec.sessionId ?? 'sess-dl',
      });
      registeredArtifacts.push(art);
    };

    const agentBrowser = {
      key: 'agent',
      name: 'Chrome (agent)',
      source: 'agent',
      status: 'connected',
      downloadDir: dlDir,
      cdp: { closed: false, send: async () => ({}) },
    };
    const tab = lane.tabFor(agentBrowser, { targetId: 'tgt-dl-1', title: 'ERP Export', url: 'https://erp.example.test/reports?token=SECRET' });
    tab.mainFrameId = 'frame-main';
    tab.ownerSessionId = 'sess-dl';
    tab.lastSessionId = 'sess-dl';

    // 1a. Legit completed download inside expectedDir -> file='verified', uiProjection='file_verified', onVerifiedDownload fires once -> ArtifactBridge resolves
    lane.onEvent(agentBrowser, {
      method: 'Browser.downloadWillBegin',
      params: { frameId: 'frame-main', guid: 'cdp-legit-1', suggestedFilename: 'q4_report.csv', url: 'https://erp.example.test/q4_report.csv' },
    });
    assert.equal(tab.downloads[0].file, 'unverified', 'in-progress download must start unverified');
    assert.equal(tab.downloads[0].verifiedPath, undefined, 'in-progress download must never expose verifiedPath');
    assert.equal(verifiedCallbacks.length, 0);

    lane.onEvent(agentBrowser, {
      method: 'Browser.downloadProgress',
      params: { guid: 'cdp-legit-1', state: 'inProgress', receivedBytes: 5, filePath: legitCsv },
    });
    assert.equal(tab.downloads[0].file, 'unverified');
    assert.equal(verifiedCallbacks.length, 0);

    lane.onEvent(agentBrowser, {
      method: 'Browser.downloadProgress',
      params: {
        guid: 'cdp-legit-1',
        state: 'completed',
        receivedBytes: Buffer.byteLength('colA,colB\n1,2\n', 'utf8'),
        totalBytes: Buffer.byteLength('colA,colB\n1,2\n', 'utf8'),
        filePath: legitCsv,
      },
    });
    // Synchronous state before disk check finishes must stay unverified
    assert.equal(tab.downloads[0].file, 'unverified', 'completed CDP event must not claim verified before disk check');
    await lane.flushDownloadVerifications();

    assert.equal(tab.downloads[0].file, 'verified');
    assert.equal(tab.downloads[0].uiProjection, 'file_verified');
    assert.equal(tab.downloads[0].executableRisk, false);
    assert.equal(tab.downloads[0].verifiedPath.toLowerCase(), path.resolve(legitCsv).toLowerCase());
    assert.equal(verifiedCallbacks.length, 1, 'onVerifiedDownload must fire exactly once on verified CDP download');
    assert.equal(verifiedCallbacks[0].sourceLane, 'browser_cdp');
    assert.equal(verifiedCallbacks[0].origin, 'https://erp.example.test');
    assert.equal(verifiedCallbacks[0].sessionId, 'sess-dl');
    assert.equal(registeredArtifacts.length, 1);

    const resolvedArt = bridge.resolveArtifactRef(`${ARTIFACT_REF_PREFIX}${registeredArtifacts[0].id}`, { sessionId: 'sess-dl' });
    assert.equal(resolvedArt.isRef, true);
    assert.equal(resolvedArt.basename, 'q4_report.csv');

    // 1b. Duplicate completed event for same guid+path must NOT double-fire onVerifiedDownload
    lane.onEvent(agentBrowser, {
      method: 'Browser.downloadProgress',
      params: { guid: 'cdp-legit-1', state: 'completed', receivedBytes: Buffer.byteLength('colA,colB\n1,2\n', 'utf8'), filePath: legitCsv },
    });
    await lane.flushDownloadVerifications();
    assert.equal(verifiedCallbacks.length, 1, 'duplicate completed event must not re-fire onVerifiedDownload');

    // 1c-1g. Security rejection cases: outside dir, traversal, .crdownload/.tmp/.part, .exe/.ps1, NTFS ADS
    const rejectedCases = [
      { guid: 'cdp-out', name: 'leak.csv', filePath: outsideFile, expectReason: 'outside_expected_dir', expectExec: false },
      { guid: 'cdp-trav', name: 'trav.csv', filePath: `${dlDir}${path.sep}..${path.sep}outside-downloads${path.sep}leak.csv`, expectReason: 'path_traversal', expectExec: false },
      { guid: 'cdp-crdl', name: 'partial.csv.crdownload', filePath: crdownload, expectReason: 'temp_extension_incomplete', expectExec: false },
      { guid: 'cdp-tmp', name: 'partial.tmp', filePath: tmpFile, expectReason: 'temp_extension_incomplete', expectExec: false },
      { guid: 'cdp-part', name: 'partial.part', filePath: partFile, expectReason: 'temp_extension_incomplete', expectExec: false },
      { guid: 'cdp-exe', name: 'installer.exe', filePath: exeFile, expectReason: 'executable_risk', expectExec: true },
      { guid: 'cdp-ps1', name: 'script.ps1', filePath: ps1File, expectReason: 'executable_risk', expectExec: true },
      { guid: 'cdp-ads', name: 'q4_report.csv', filePath: `${legitCsv}:evil.exe`, expectReason: 'ntfs_ads_forbidden', expectExec: false },
    ];
    for (const tc of rejectedCases) {
      lane.onEvent(agentBrowser, {
        method: 'Browser.downloadWillBegin',
        params: { frameId: 'frame-main', guid: tc.guid, suggestedFilename: tc.name, url: `https://erp.example.test/${tc.name}` },
      });
      lane.onEvent(agentBrowser, {
        method: 'Browser.downloadProgress',
        params: { guid: tc.guid, state: 'completed', receivedBytes: 10, filePath: tc.filePath },
      });
    }
    await lane.flushDownloadVerifications();
    for (const tc of rejectedCases) {
      const dlItem = tab.downloads.find(d => d.guid === tc.guid);
      assert.ok(dlItem, `missing download entry for ${tc.guid}`);
      assert.notEqual(dlItem.file, 'verified', `${tc.guid} must NEVER become verified`);
      assert.notEqual(dlItem.uiProjection, 'file_verified', `${tc.guid} uiProjection must NEVER be file_verified`);
      assert.equal(dlItem.verifiedPath, undefined, `${tc.guid} must NEVER expose verifiedPath`);
      assert.equal(dlItem.failureReason, tc.expectReason, `${tc.guid} expected failureReason=${tc.expectReason}, got ${dlItem.failureReason}`);
      if (tc.expectExec) {
        assert.equal(dlItem.executableRisk, true, `${tc.guid} must set executableRisk=true`);
      }
    }
    assert.equal(verifiedCallbacks.length, 1, 'none of the rejected downloads may trigger onVerifiedDownload');

    // 1e & 1h. Symlink/reparse point & TOCTOU stat-identity change rejection via injected downloadFsOps
    const realFsOps = lane.downloadFsOps;
    let toctouChecks = 0;
    lane.downloadFsOps = {
      lstat: async p => {
        if (path.resolve(p).toLowerCase() === path.resolve(symlinkTarget).toLowerCase()) {
          return { isSymbolicLink: () => true, isReparsePoint: true, isFile: () => false, size: 8, mtimeMs: 100 };
        }
        if (path.resolve(p).toLowerCase() === path.resolve(toctouFile).toLowerCase()) {
          toctouChecks++;
          return { isSymbolicLink: () => false, isFile: () => true, size: toctouChecks === 1 ? 13 : 99, mtimeMs: 100 + toctouChecks, ino: 1, dev: 1 };
        }
        return realFsOps.lstat(p);
      },
      realpath: p => realFsOps.realpath(p),
    };
    lane.onEvent(agentBrowser, {
      method: 'Browser.downloadWillBegin',
      params: { frameId: 'frame-main', guid: 'cdp-sym', suggestedFilename: 'sym_report.csv', url: 'https://erp.example.test/sym' },
    });
    lane.onEvent(agentBrowser, {
      method: 'Browser.downloadProgress',
      params: { guid: 'cdp-sym', state: 'completed', receivedBytes: 8, filePath: symlinkTarget },
    });
    lane.onEvent(agentBrowser, {
      method: 'Browser.downloadWillBegin',
      params: { frameId: 'frame-main', guid: 'cdp-toctou', suggestedFilename: 'toctou.csv', url: 'https://erp.example.test/toctou' },
    });
    lane.onEvent(agentBrowser, {
      method: 'Browser.downloadProgress',
      params: { guid: 'cdp-toctou', state: 'completed', receivedBytes: 13, filePath: toctouFile },
    });
    await lane.flushDownloadVerifications();
    lane.downloadFsOps = realFsOps;

    const symItem = tab.downloads.find(d => d.guid === 'cdp-sym');
    const toctouItem = tab.downloads.find(d => d.guid === 'cdp-toctou');
    assert.equal(symItem.file, 'unavailable');
    assert.equal(symItem.failureReason, 'symlink_or_reparse_point');
    assert.equal(symItem.verifiedPath, undefined);
    assert.equal(toctouItem.file, 'unavailable');
    assert.equal(toctouItem.failureReason, 'stat_identity_changed');
    assert.equal(toctouItem.verifiedPath, undefined);
    assert.equal(verifiedCallbacks.length, 1, 'symlink and TOCTOU failures must never trigger onVerifiedDownload');

    // 1i-0. Ambiguous same-origin download without frameId / unique nav MUST NOT blindly bind to the first same-origin tab.
    {
      const multiBrowser = {
        key: 'bmulti',
        name: 'Edge (agent)',
        source: 'agent',
        status: 'connected',
        downloadDir: dlDir,
        cdp: { closed: false, send: async () => ({}) },
      };
      const sameA = lane.tabFor(multiBrowser, { targetId: 'tgt-so-a', title: 'Files A', url: 'https://same-origin.test/a' });
      const sameB = lane.tabFor(multiBrowser, { targetId: 'tgt-so-b', title: 'Files B', url: 'https://same-origin.test/b' });
      const uniqTab = lane.tabFor(multiBrowser, { targetId: 'tgt-uniq', title: 'Other', url: 'https://unique-origin.test/page' });
      sameA.mainFrameId = 'f-so-a';
      sameB.mainFrameId = 'f-so-b';
      uniqTab.mainFrameId = 'f-uniq';
      lane.onEvent(multiBrowser, {
        method: 'Browser.downloadWillBegin',
        params: { frameId: 'f-unknown', guid: 'cdp-so-ambig', suggestedFilename: 'report.pdf', url: 'https://same-origin.test/files/report.pdf' },
      });
      const ambigRec = multiBrowser._recentDownloadBegins?.find(r => r.guid === 'cdp-so-ambig');
      assert.ok(ambigRec, 'ambiguous same-origin download begin must still be recorded');
      assert.equal(ambigRec.tabKey, null, 'ambiguous same-origin download must NOT pick first same-origin tab');
      assert.equal(sameA.downloads.some(d => d.guid === 'cdp-so-ambig'), false);
      assert.equal(sameB.downloads.some(d => d.guid === 'cdp-so-ambig'), false);

      // Unique origin match (1 tab on unique-origin.test) still attributes cleanly.
      lane.onEvent(multiBrowser, {
        method: 'Browser.downloadWillBegin',
        params: { frameId: 'f-unknown-2', guid: 'cdp-uniq-ok', suggestedFilename: 'unique.pdf', url: 'https://unique-origin.test/files/unique.pdf' },
      });
      const uniqRec = multiBrowser._recentDownloadBegins?.find(r => r.guid === 'cdp-uniq-ok');
      assert.equal(uniqRec?.tabKey, uniqTab.key, 'unique same-origin tab must still receive download attribution');
      assert.equal(uniqTab.downloads.some(d => d.guid === 'cdp-uniq-ok'), true);

      // Edge cases: null/empty frameId with null mainFrameId, duplicate frameId across tabs,
      // and unrelated pendingNavUrl on another session's same-origin tab MUST all stay unattributed (null).
      for (const mode of ['empty', 'null', 'duplicate', 'unrelated_pending', 'unique_frame']) {
        const b = { key: `b-${mode}`, name: 'Edge (agent)', source: 'agent', status: 'connected', downloadDir: dlDir, cdp: { closed: false, send: async () => ({}) } };
        const tA = lane.tabFor(b, { targetId: `tA-${mode}`, title: 'A', url: 'https://shared-dl.test/a' });
        const tB = lane.tabFor(b, { targetId: `tB-${mode}`, title: 'B', url: 'https://shared-dl.test/b' });
        tA.ownerSessionId = 'sess-a';
        tB.ownerSessionId = 'sess-b';
        tA.mainFrameId = mode === 'null' ? null : (mode === 'duplicate' ? 'dup-f' : 'fA');
        tB.mainFrameId = mode === 'null' ? null : (mode === 'duplicate' ? 'dup-f' : 'fB');
        if (mode === 'unrelated_pending') {
          tA._pendingNavAt = Date.now();
          tA._pendingNavUrl = 'https://unrelated-nav.test/page';
        }
        const evFrameId = mode === 'unique_frame' ? 'fB' : (mode === 'duplicate' ? 'dup-f' : (mode === 'null' ? null : undefined));
        lane.onEvent(b, {
          method: 'Browser.downloadWillBegin',
          params: { frameId: evFrameId, guid: `g-${mode}`, suggestedFilename: `${mode}.bin`, url: 'https://shared-dl.test/file.bin' },
        });
        const rec = b._recentDownloadBegins?.find(r => r.guid === `g-${mode}`);
        if (mode === 'unique_frame') {
          assert.equal(rec?.tabKey, tB.key, 'unique non-empty frameId must attribute to exact tab');
          assert.equal(tB.downloads.some(d => d.guid === `g-${mode}`), true);
        } else {
          assert.equal(rec?.tabKey, null, `ambiguous mode "${mode}" must NOT blindly pick a tab`);
          assert.equal(tA.downloads.length, 0, `ambiguous mode "${mode}" must not attach to tab A`);
          assert.equal(tB.downloads.length, 0, `ambiguous mode "${mode}" must not attach to tab B`);
        }
      }
    }

    // 1i. Extension DSH.downloadUpdated verified download also triggers onVerifiedDownload with sourceLane='browser_extension'
    const extBrowser = {
      key: 'bextdl',
      name: 'Chrome (extension)',
      source: 'extension',
      status: 'connected',
      downloadDir: dlDir,
      extCaps: { downloadTracking: 1 },
      cdp: { closed: false, send: async () => ({}) },
    };
    const extTab = lane.tabFor(extBrowser, { targetId: 'ext-tgt-dl', tabId: 303, title: 'Portal', url: 'https://portal.example.test/invoices' });
    extTab.lastSessionId = 'sess-dl';
    lane.onEvent(extBrowser, {
      method: 'DSH.downloadUpdated',
      params: {
        record: {
          recordId: 'ext-dl-1',
          taskId: 'task-ext',
          tabId: 303,
          chromeDownloadId: 501,
          transfer: 'completed',
          tracking: 'ended',
          file: 'unverified',
          filename: extLegitFile,
          totalBytes: Buffer.byteLength('%PDF-1.4 fake', 'utf8'),
        },
      },
    });
    await lane.flushDownloadVerifications();
    assert.equal(verifiedCallbacks.length, 2, 'verified extension download must also trigger onVerifiedDownload');
    assert.equal(verifiedCallbacks[1].sourceLane, 'browser_extension');
    assert.equal(verifiedCallbacks[1].origin, 'https://portal.example.test');
    assert.equal(registeredArtifacts.length, 2);

    // Agent downloads arrive under Chromium GUIDs. Concurrent collisions, including
    // duplicates of the completion event, must preserve every existing file.
    let behavior;
    agentBrowser.cdp.send = async (method, args) => { if (method === 'Browser.setDownloadBehavior') behavior = args.behavior; };
    await lane.prepareAgent(agentBrowser);
    assert.equal(behavior, 'allowAndName');
    agentBrowser.kept = 'synthetic-profile';
    agentBrowser.shared = true;
    tab.sessionId = 'attached';
    lane.onEvent(agentBrowser, {
      method: 'Browser.downloadWillBegin',
      params: { frameId: 'another-client', guid: randomUUID(), suggestedFilename: 'other.csv', url: tab.url },
    });
    assert.equal(tab.downloads.some(d => d.suggestedFilename === 'other.csv'), false);
    tab.acting = 1;
    for (const openerId of ['another-client', tab.targetId]) {
      const targetId = 'popup-' + openerId;
      lane.onEvent(agentBrowser, {
        method: 'Target.targetCreated', params: { targetInfo: { type: 'page', targetId, openerId, url: 'about:blank' } },
      });
      lane.onEvent(agentBrowser, {
        method: 'Browser.downloadWillBegin',
        params: { frameId: targetId, guid: randomUUID(), suggestedFilename: targetId + '.csv', url: tab.url },
      });
      assert.equal(tab.downloads.some(d => d.suggestedFilename === targetId + '.csv'), openerId === tab.targetId);
    }
    tab.acting = 0;
    const stage = async (name, data) => {
      const guid = randomUUID();
      const filePath = path.join(dlDir, guid);
      await writeFile(filePath, data);
      lane.onEvent(agentBrowser, {
        method: 'Browser.downloadWillBegin',
        params: { frameId: 'frame-main', guid, suggestedFilename: name, url: tab.url },
      });
      return { guid, state: 'completed', filePath, totalBytes: Buffer.byteLength(data) };
    };
    const finish = params => lane.onEvent(agentBrowser, { method: 'Browser.downloadProgress', params });
    const filename = '报表.csv';
    const previous = path.join(dlDir, filename);
    await writeFile(previous, 'old');
    const [first, second] = await Promise.all([stage(filename, 'one'), stage(filename, 'two')]);
    finish(first);
    finish({ ...second, filePath: undefined });
    finish(first);
    await lane.flushDownloadVerifications();
    finish(first);
    await lane.flushDownloadVerifications();
    assert.equal(await readFile(previous, 'utf8'), 'old');
    assert.equal(registeredArtifacts.length, 4);
    const names = [];
    for (const [entry, data] of [[first, 'one'], [second, 'two']]) {
      const record = verifiedCallbacks.find(rec => rec.cdpGuid === entry.guid);
      assert.equal(record.filePath, record.verifiedPath);
      assert.equal(await readFile(record.filePath, 'utf8'), data);
      assert.equal((await lstat(record.filePath)).nlink, 1);
      await assert.rejects(lstat(entry.filePath), { code: 'ENOENT' });
      names.push(path.basename(record.filePath));
    }
    assert.deepEqual(names.sort(), ['报表 (1).csv', '报表 (2).csv']);
    // A temporary sharing violation must not expose the published file as a hard link.
    let busy = 0, locks = 0, copies = 0;
    lane.downloadFsOps = { ...realFsOps, rename: (from, to) => {
      if (++locks === 1) throw Object.assign(new Error('scan'), { code: 'EACCES' });
      return realFsOps.rename(from, to);
    }, copyFile: (...args) => {
      if (++copies === 1) throw Object.assign(new Error('scan'), { code: 'EBUSY' });
      return realFsOps.copyFile(...args);
    }, unlink: p => {
      if (++busy === 1) throw Object.assign(new Error('scan'), { code: 'EBUSY' });
      return realFsOps.unlink(p);
    } };
    const long = await stage('a'.repeat(249) + '.csv', 'third');
    finish(long);
    await lane.flushDownloadVerifications();
    lane.downloadFsOps = realFsOps;
    assert.equal(locks, 2);
    assert.equal(copies, 2);
    assert.equal(busy, 2);
    const third = verifiedCallbacks.find(rec => rec.cdpGuid === long.guid);
    assert.equal(path.extname(third.verifiedPath), '.csv');
    assert.equal(await readFile(third.verifiedPath, 'utf8'), 'third');
    assert.equal((await lstat(third.verifiedPath)).nlink, 1);
    assert.equal(registeredArtifacts.length, 5);
    for (const unsafe of ['../outside.csv', 'bad:ads.csv', 'CON.txt', 'name.exe.', 'test.exe']) {
      finish(await stage(unsafe, 'untrusted'));
    }
    finish({ ...await stage('forged.csv', 'old'), filePath: previous });
    await lane.flushDownloadVerifications();
    assert.equal(verifiedCallbacks.length, 5);
    assert.equal(tab.downloads.find(d => d.suggestedFilename === 'test.exe')?.executableRisk, true);
    assert.equal(await readFile(previous, 'utf8'), 'old');

    // A scanner can block the claim, copy, or cleanup. A new file at that path is not ours.
    for (const operation of ['rename', 'copyFile', 'unlink']) {
      const name = 'changed-' + operation + '.csv';
      const changed = await stage(name, 'abc');
      let attempts = 0, replaced;
      lane.downloadFsOps = { ...realFsOps, [operation]: async source => {
        attempts++;
        replaced = source;
        await realFsOps.rename(source, source + '.original');
        await writeFile(source, 'xyz');
        throw Object.assign(new Error('scan'), { code: 'EBUSY' });
      } };
      finish(changed);
      await lane.flushDownloadVerifications();
      lane.downloadFsOps = realFsOps;
      assert.equal(attempts, 1);
      assert.equal(await readFile(replaced, 'utf8'), 'xyz');
      const output = path.join(dlDir, name);
      if (operation === 'unlink') {
        assert.equal(await readFile(output, 'utf8'), 'abc');
        assert.equal(registeredArtifacts.length, 6);
      } else {
        await assert.rejects(lstat(output), { code: 'ENOENT' });
        assert.equal(registeredArtifacts.length, 5);
      }
    }
    const realCopy=realFsOps.copyFile;
    lane.downloadFsOps={...realFsOps,async copyFile(...args){
      try{await realCopy(...args)}catch(e){
        await globalThis.wcuCopyObserved?.(e.code);throw e;
      }
      await globalThis.wcuCopyObserved?.('ok');
    }};
    // Only fixture files in this VM. Allow a rename, deny reads until the observer releases the handle.
    const { spawn }=await import('node:child_process');
    const { once }=await import('node:events');
    const { readdir }=await import('node:fs/promises');
    const { createInterface }=await import('node:readline');
    const sourceScript = [
      "$ErrorActionPreference='Stop'",
      "$h=[IO.File]::Open($env:FILE_FOR_TEST,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Delete)",
      "try {[Console]::WriteLine('held');$null=[Console]::ReadLine()} finally {$h.Dispose()}",
      "[Console]::WriteLine('released')"
    ].join(';');
    for(const kept of [false,true]){
      agentBrowser.kept=kept?'fixture-profile':null;
      agentBrowser.shared=kept;
      for(const scenario of ['normal','transient','persistent']){
        const label='receipt-'+kept+'-'+scenario+'.csv';
        const payload='expected,'+scenario;
        const file=await stage(label,payload);
        const observation={kept,scenario,events:[]};
        const was=registeredArtifacts.length;
        const tmpBefore=(await readdir(dlDir)).filter(f=>f.endsWith('.tmp')).length;
        let end=null;
        if(scenario!=='normal'){
          const lock=spawn(process.env.WINDOWS_CU_POWERSHELL,['-NoProfile','-NonInteractive','-Command',sourceScript],{
            env:{...process.env,FILE_FOR_TEST:file.filePath},windowsHide:true,stdio:['pipe','pipe','inherit']
          });
          const lines=createInterface({input:lock.stdout});
          const exit=once(lock,'exit');
          const next=async()=>Promise.race([once(lines,'line').then(x=>x[0]),exit.then(([code])=>{throw Error('early exit '+code)})]);
          assert.equal(await next(),'held');
          let unlock;
          const release=()=>unlock??=(async()=>{
            const ack=next();
            lock.stdin.end('done\n');
            assert.equal(await ack,'released');
            const [code]=await exit;
            assert.equal(code,0);
          })();
          end=release;
        }
        globalThis.wcuCopyObserved=async code=>{
          observation.events.push(code);
          if(scenario==='transient' && ['EACCES','EBUSY','EPERM'].includes(code))await end();
        };
        try {
          finish(file);
          await lane.flushDownloadVerifications();
        } finally {
          await end?.();
          delete globalThis.wcuCopyObserved;
        }
        const delivered=verifiedCallbacks.find(x=>x.cdpGuid===file.guid);
        const files=await readdir(dlDir);
        observation.delivery=Boolean(delivered);
        observation.artifacts=registeredArtifacts.length-was;
        observation.target=files.includes(label);
        observation.raw=files.includes(file.guid);
        observation.claimCount=files.filter(f=>f.endsWith('.tmp')).length;
        console.log('LOCK',JSON.stringify(observation));
        if(delivered) assert.equal(await readFile(delivered.filePath,'utf8'),payload);
        assert.equal(await readFile(previous,'utf8'),'old');
        assert.equal(observation.artifacts,Number(observation.delivery));
        assert.equal(observation.target,observation.delivery);
        assert.equal(observation.claimCount-tmpBefore, Number(kept && scenario==='persistent'));
        assert.equal(observation.raw,!kept && scenario==='persistent');
        if(scenario==='normal')assert.ok(observation.delivery);
        if(scenario==='transient'){
          assert.equal(observation.delivery,true);
          assert.deepEqual(observation.events,['EBUSY','ok']);
        }
        if(scenario==='persistent')assert.deepEqual(observation.events,['EBUSY','EBUSY','EBUSY']);
        if(scenario==='persistent')assert.ok(!observation.delivery);
      }
    }
    results.managedCdpDownloadVerification = 'passed';
  }

  // ==========================================================================
  // 2. list_windows (annotateWindows) + probeTabWebMcp Speed & Cache Fix
  // ==========================================================================
  {
    const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on' } });
    // Avoid real external discovery during pure unit timing test.
    lane.discover = async () => [...lane.browsers.values()];
    lane.userCandidate = async () => null;
    lane.userDefaultApp = async () => null;
    lane.bidiBackend = async () => null;

    let fullAxTreeCalls = 0;
    let resolveNodeCalls = 0;
    let webMcpCallFnCalls = 0;
    let cdpEvalCalls = 0;

    const extTargetInfos = Array.from({ length: 12 }, (_, idx) => ({
      targetId: `ext-t-${idx + 1}`,
      tabId: 100 + idx + 1,
      type: 'page',
      title: `Ext Tab ${idx + 1}`,
      url: `https://app.example.test/tab-${idx + 1}`,
      documentVersion: 1,
    }));
    const extBrowser = {
      key: 'bextspeed',
      name: 'Chrome (extension)',
      source: 'extension',
      status: 'connected',
      extCaps: { pageOpsLevel: 2, webMcpProbe: 1 },
      cdp: {
        closed: false,
        send: async (method, params) => {
          if (method === 'Target.getTargets') return { targetInfos: extTargetInfos };
          if (method === 'Accessibility.getFullAXTree') {
            fullAxTreeCalls++;
            await new Promise(r => setTimeout(r, 80)); // would add ~960ms across 12 tabs if erroneously called
            return {
              nodes: [
                { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Ext Tab 1' }, backendDOMNodeId: 1001, childIds: ['2'] },
                { nodeId: '2', role: { value: 'button' }, name: { value: 'Run' }, backendDOMNodeId: 1002 },
              ],
            };
          }
          if (method === 'DOM.resolveNode') {
            resolveNodeCalls++;
            return { object: { objectId: `root-obj-${params?.backendNodeId}` } };
          }
          if (method === 'Runtime.callFunctionOn' || method === 'DSH.elementFunction') {
            const fnText = String(params?.functionDeclaration ?? params?.operation ?? '');
            if (fnText.includes('modelContext') || fnText === 'webMcpProbe') {
              webMcpCallFnCalls++;
              return { result: { value: { detected: true, toolCount: 2, toolNames: ['lookup_order', 'list_tickets'] } } };
            }
            return { result: { value: null } };
          }
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-main', url: 'https://app.example.test/tab-1' } } };
          if (method === 'Page.getLayoutMetrics') return { cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720 }, cssContentSize: { width: 1280, height: 720 } };
          if (method === 'Runtime.evaluate') return { result: { value: 'https://app.example.test/tab-1' } };
          return {};
        },
      },
    };
    lane.browsers.set('extension://bextspeed/1', extBrowser);

    const cdpTargetInfos = Array.from({ length: 6 }, (_, idx) => ({
      targetId: `cdp-t-${idx + 1}`,
      type: 'page',
      title: `CDP Tab ${idx + 1}`,
      url: `https://docs.example.test/p-${idx + 1}`,
    }));
    const cdpBrowser = {
      key: 'agent',
      name: 'Chrome (agent)',
      source: 'agent',
      status: 'connected',
      headless: true,
      cdp: {
        closed: false,
        send: async (method, params) => {
          if (method === 'Target.getTargets') return { targetInfos: cdpTargetInfos };
          if (method === 'Runtime.evaluate') {
            if (String(params?.expression ?? '').includes('modelContext')) {
              cdpEvalCalls++;
              await new Promise(r => setTimeout(r, 60));
              return { result: { value: { detected: true, toolCount: 1, toolNames: ['search_docs'] } } };
            }
            return { result: { value: 'https://docs.example.test/p-1' } };
          }
          if (method === 'Accessibility.getFullAXTree') {
            fullAxTreeCalls++;
            return { nodes: [{ nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Docs' }, backendDOMNodeId: 2001 }] };
          }
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-cdp', url: 'https://docs.example.test/p-1' } } };
          if (method === 'Page.getLayoutMetrics') return { cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720 }, cssContentSize: { width: 1280, height: 720 } };
          return {};
        },
      },
    };
    lane.browsers.set('ws://mock-agent', cdpBrowser);

    // Pre-attach sessionId on all 18 tabs (this was the exact trigger of the 12x getFullAXTree storm!)
    const extTabs = extTargetInfos.map(info => {
      const t = lane.tabFor(extBrowser, info);
      t.sessionId = `sess-${info.targetId}`;
      t.mainFrameId = 'f-main';
      t.document = 'doc-1';
      return t;
    });
    const cdpTabs = cdpTargetInfos.map(info => {
      const t = lane.tabFor(cdpBrowser, info);
      t.sessionId = `sess-${info.targetId}`;
      t.mainFrameId = 'f-cdp';
      t.document = 'doc-cdp-1';
      return t;
    });

    // 2a. Multi-tab annotateWindows (list_windows) MUST issue ZERO getFullAXTree and ZERO per-tab probes!
    const t0 = Date.now();
    const listed1 = await lane.annotateWindows({ windows: [] });
    const listElapsedMs = Date.now() - t0;
    assert.equal(fullAxTreeCalls, 0, 'list_windows MUST NEVER invoke Accessibility.getFullAXTree');
    assert.equal(resolveNodeCalls, 0, 'list_windows MUST NOT invoke DOM.resolveNode per tab');
    assert.equal(webMcpCallFnCalls, 0, 'list_windows MUST NOT invoke WEB_MCP_PROBE per tab');
    assert.equal(cdpEvalCalls, 0, 'list_windows MUST NOT invoke Runtime.evaluate WEB_MCP_PROBE per tab');
    const listBudgetMs = scaleTimeout(600);
    assert.ok(
      listElapsedMs < listBudgetMs,
      `18-tab list_windows should finish well below the 12x80ms=960ms regression floor (<${listBudgetMs}ms), took ${listElapsedMs}ms`,
    );
    assert.equal(listed1.browserLane.browsers.length, 2);

    // 2b. Calling probeTabWebMcp(extTab) without a captured rootBackendNodeId MUST NOT fall back to getFullAXTree
    const uncachedExtProbe = await lane.probeTabWebMcp(extTabs[0]);
    assert.equal(uncachedExtProbe, null);
    assert.equal(fullAxTreeCalls, 0, 'probeTabWebMcp on extension tab must never call Accessibility.getFullAXTree');

    // 2c. Explicit observation (outline) captures rootBackendNodeId once and probes WebMCP with ZERO extra getFullAXTree
    const axCallsBeforeOutline = fullAxTreeCalls;
    await lane.outline(extTabs[0], 200, {});
    const axCallsAfterOutline = fullAxTreeCalls - axCallsBeforeOutline;
    assert.equal(axCallsAfterOutline, 1, 'outline() should read AX tree exactly once (0 extra calls from probeTabWebMcp)');
    assert.equal(resolveNodeCalls, 1, 'probeTabWebMcp reuses captured root backendDOMNodeId via DOM.resolveNode');
    assert.equal(webMcpCallFnCalls, 1, 'probeTabWebMcp executes read-only WEB_MCP_PROBE once');
    assert.deepEqual(extTabs[0].webMcp, { detected: true, toolCount: 2, toolNames: ['lookup_order', 'list_tickets'] });

    // Second outline & probeTabWebMcp on same document -> cached, 0 extra WebMCP probes!
    await lane.outline(extTabs[0], 200, {});
    const cachedExtRes = await lane.probeTabWebMcp(extTabs[0]);
    assert.deepEqual(cachedExtRes, { detected: true, toolCount: 2, toolNames: ['lookup_order', 'list_tickets'] });
    assert.equal(resolveNodeCalls, 1, 'cached WebMCP hit must issue 0 extra DOM.resolveNode calls');
    assert.equal(webMcpCallFnCalls, 1, 'cached WebMCP hit must issue 0 extra WEB_MCP_PROBE calls');

    // Direct CDP explicit probeTabWebMcp caches on same document
    const cdpProbe1 = await lane.probeTabWebMcp(cdpTabs[0]);
    assert.deepEqual(cdpProbe1, { detected: true, toolCount: 1, toolNames: ['search_docs'] });
    assert.equal(cdpEvalCalls, 1);
    const cdpProbe2 = await lane.probeTabWebMcp(cdpTabs[0]);
    assert.deepEqual(cdpProbe2, { detected: true, toolCount: 1, toolNames: ['search_docs'] });
    assert.equal(cdpEvalCalls, 1, 'repeated probeTabWebMcp on same CDP doc must use cache');

    // 2d. Subsequent annotateWindows returns cached webMcp with 0 extra RPCs!
    const axBeforeList2 = fullAxTreeCalls;
    const listed2 = await lane.annotateWindows({ windows: [] });
    assert.equal(fullAxTreeCalls, axBeforeList2, 'subsequent list_windows still makes 0 Accessibility.getFullAXTree calls');
    assert.equal(cdpEvalCalls, 1, 'subsequent list_windows makes 0 Runtime.evaluate probes');
    const extListedTab = listed2.browserLane.browsers.find(b => b.id === 'bextspeed').tabs.find(t => t.id === extTabs[0].key);
    const cdpListedTab = listed2.browserLane.browsers.find(b => b.id === 'agent').tabs.find(t => t.id === cdpTabs[0].key);
    assert.deepEqual(extListedTab.webMcp, { detected: true, toolCount: 2, toolNames: ['lookup_order', 'list_tickets'] });
    assert.deepEqual(cdpListedTab.webMcp, { detected: true, toolCount: 1, toolNames: ['search_docs'] });

    // 2e. Navigation invalidates WebMCP cache cleanly
    lane.onEvent(extBrowser, {
      method: 'Target.targetInfoChanged',
      params: { targetInfo: { targetId: extTabs[0].targetId, title: 'New Page', url: 'https://app.example.test/other' } },
    });
    assert.equal(extTabs[0].webMcp, null);
    assert.equal(extTabs[0]._webMcpCacheKey, null);

    // 2f. timeout-retry: transient timeout / error / null response MUST NOT be cached as false; next probe retries!
    {
      let extAttempts = 0;
      let cdpAttempts = 0;
      const retryExtBrowser = {
        key: 'bextretry',
        name: 'Chrome (extension)',
        source: 'extension',
        status: 'connected',
        extCaps: { pageOpsLevel: 2, webMcpProbe: 1 },
        cdp: {
          closed: false,
          send: async (method, params) => {
            if (method === 'DOM.resolveNode') return { object: { objectId: 'retry-root-1' } };
            if (method === 'Runtime.callFunctionOn' || method === 'DSH.elementFunction') {
              extAttempts++;
              if (extAttempts === 1) throw new Error('Timed out waiting for Runtime.callFunctionOn');
              if (extAttempts === 2) return { result: { value: null } };
              return { result: { value: { detected: true, toolCount: 1, toolNames: ['recovered_ext_tool'] } } };
            }
            return {};
          },
        },
      };
      const retryExtTab = lane.tabFor(retryExtBrowser, { targetId: 'ext-retry-1', tabId: 401, title: 'Retry Ext', url: 'https://retry.example.test/ext', documentVersion: 1 });
      retryExtTab.sessionId = 'sess-retry-ext';
      retryExtTab.document = 'doc-retry-1';

      // Attempt 1 throws -> NOT cached
      assert.equal(await lane.probeTabWebMcp(retryExtTab, { rootBackendNodeId: 901 }), null);
      assert.equal(retryExtTab._webMcpCacheKey, null, 'extension timeout error must NOT populate _webMcpCacheKey');
      // Attempt 2 returns null -> NOT cached
      assert.equal(await lane.probeTabWebMcp(retryExtTab, { rootBackendNodeId: 901 }), null);
      assert.equal(retryExtTab._webMcpCacheKey, null, 'extension null value must NOT populate _webMcpCacheKey');
      // Attempt 3 succeeds -> cached & returned
      const extRecovered = await lane.probeTabWebMcp(retryExtTab, { rootBackendNodeId: 901 });
      assert.deepEqual(extRecovered, { detected: true, toolCount: 1, toolNames: ['recovered_ext_tool'] });
      assert.equal(extAttempts, 3);
      assert.equal(retryExtTab._webMcpCacheKey, lane.webMcpCacheKey(retryExtTab));
      // Attempt 4 hits cache (0 extra RPC)
      assert.deepEqual(await lane.probeTabWebMcp(retryExtTab, { rootBackendNodeId: 901 }), extRecovered);
      assert.equal(extAttempts, 3);

      const retryCdpBrowser = {
        key: 'cdpretry',
        name: 'Chrome (agent)',
        source: 'agent',
        status: 'connected',
        cdp: {
          closed: false,
          send: async method => {
            if (method === 'Runtime.evaluate') {
              cdpAttempts++;
              if (cdpAttempts === 1) throw new Error('Timed out waiting for Runtime.evaluate');
              if (cdpAttempts === 2) return { result: { value: undefined } };
              return { result: { value: { detected: true, toolCount: 1, toolNames: ['recovered_cdp_tool'] } } };
            }
            return {};
          },
        },
      };
      const retryCdpTab = lane.tabFor(retryCdpBrowser, { targetId: 'cdp-retry-1', title: 'Retry CDP', url: 'https://retry.example.test/cdp' });
      retryCdpTab.sessionId = 'sess-retry-cdp';
      retryCdpTab.document = 'doc-cdp-retry';

      assert.equal(await lane.probeTabWebMcp(retryCdpTab), null);
      assert.equal(retryCdpTab._webMcpCacheKey, null, 'CDP timeout error must NOT populate _webMcpCacheKey');
      assert.equal(await lane.probeTabWebMcp(retryCdpTab), null);
      assert.equal(retryCdpTab._webMcpCacheKey, null, 'CDP undefined value must NOT populate _webMcpCacheKey');
      const cdpRecovered = await lane.probeTabWebMcp(retryCdpTab);
      assert.deepEqual(cdpRecovered, { detected: true, toolCount: 1, toolNames: ['recovered_cdp_tool'] });
      assert.equal(cdpAttempts, 3);
      assert.deepEqual(await lane.probeTabWebMcp(retryCdpTab), cdpRecovered);
      assert.equal(cdpAttempts, 3);
    }

    // 2g. stale-cross-nav-drop: delayed responses across navigation or session change MUST be dropped and NEVER poison new doc!
    {
      let releaseResolveNode;
      let releaseExtCall;
      let extProbeCallsAfterResolveNav = 0;
      const navExtBrowser = {
        key: 'bextnav',
        name: 'Chrome (extension)',
        source: 'extension',
        status: 'connected',
        extCaps: { pageOpsLevel: 2, webMcpProbe: 1 },
        cdp: {
          closed: false,
          send: async method => {
            if (method === 'DOM.resolveNode') {
              if (releaseResolveNode) {
                await new Promise(resolve => { releaseResolveNode = resolve; });
              }
              return { object: { objectId: 'stale-root-obj' } };
            }
            if (method === 'Runtime.callFunctionOn' || method === 'DSH.elementFunction') {
              extProbeCallsAfterResolveNav++;
              if (releaseExtCall) {
                await new Promise(resolve => { releaseExtCall = resolve; });
              }
              return { result: { value: { detected: true, toolCount: 1, toolNames: ['stale_old_page_tool'] } } };
            }
            return {};
          },
        },
      };

      // Case 1: Navigation occurs while DOM.resolveNode is in-flight -> drop before call(WEB_MCP_PROBE)!
      const navTab1 = lane.tabFor(navExtBrowser, { targetId: 'ext-nav-1', tabId: 402, title: 'Old Page', url: 'https://old.example.test/a', documentVersion: 1 });
      navTab1.sessionId = 'sess-nav-1';
      navTab1.document = 'doc-old-1';
      releaseResolveNode = () => {};
      const pending1 = lane.probeTabWebMcp(navTab1, { rootBackendNodeId: 902 });
      await new Promise(r => setTimeout(r, 10));
      navTab1.url = 'https://new.example.test/b';
      navTab1.documentVersion = 2;
      navTab1.document = 'doc-new-2';
      releaseResolveNode();
      releaseResolveNode = null;
      assert.equal(await pending1, null, 'probe must drop stale result when navigated during DOM.resolveNode');
      assert.equal(extProbeCallsAfterResolveNav, 0, 'must skip WEB_MCP_PROBE call when tab navigated during DOM.resolveNode');
      assert.equal(navTab1.webMcp, null);
      assert.equal(navTab1._webMcpCacheKey, null);

      // Case 2: Navigation / session change occurs while WEB_MCP_PROBE is in-flight -> delayed result MUST NOT write to new page!
      const navTab2 = lane.tabFor(navExtBrowser, { targetId: 'ext-nav-2', tabId: 403, title: 'Old Page 2', url: 'https://old.example.test/c', documentVersion: 1 });
      navTab2.sessionId = 'sess-nav-2a';
      navTab2.document = 'doc-old-2';
      releaseExtCall = () => {};
      const pending2 = lane.probeTabWebMcp(navTab2, { rootBackendNodeId: 903 });
      await new Promise(r => setTimeout(r, 10));
      navTab2.sessionId = 'sess-nav-2b'; // session detached & reattached across nav
      navTab2.url = 'https://new.example.test/d';
      navTab2.documentVersion = 2;
      releaseExtCall();
      releaseExtCall = null;
      assert.equal(await pending2, null, 'probe must drop delayed WEB_MCP_PROBE response after cross-nav/session swap');
      assert.equal(navTab2.webMcp, null, 'stale old-doc webMcp must NEVER overwrite new page');
      assert.equal(navTab2._webMcpCacheKey, null, 'stale old-doc cacheKey must NEVER poison new page');

      // Case 3: CDP Runtime.evaluate delayed across navigation -> dropped cleanly
      let releaseCdpEval = () => {};
      const navCdpBrowser = {
        key: 'cdpnav',
        name: 'Chrome (agent)',
        source: 'agent',
        status: 'connected',
        cdp: {
          closed: false,
          send: async method => {
            if (method === 'Runtime.evaluate') {
              await new Promise(resolve => { releaseCdpEval = resolve; });
              return { result: { value: { detected: true, toolCount: 1, toolNames: ['stale_cdp_tool'] } } };
            }
            return {};
          },
        },
      };
      const navCdpTab = lane.tabFor(navCdpBrowser, { targetId: 'cdp-nav-1', title: 'Old CDP', url: 'https://old.example.test/cdp' });
      navCdpTab.sessionId = 'sess-cdp-nav-1';
      navCdpTab.document = 'doc-cdp-old';
      const pendingCdp = lane.probeTabWebMcp(navCdpTab);
      await new Promise(r => setTimeout(r, 10));
      navCdpTab.url = 'https://new.example.test/cdp-new';
      navCdpTab.document = 'doc-cdp-new';
      releaseCdpEval();
      assert.equal(await pendingCdp, null, 'delayed CDP WebMCP probe across navigation must be dropped');
      assert.equal(navCdpTab.webMcp, null);
      assert.equal(navCdpTab._webMcpCacheKey, null);
    }

    // 2h. explicit-false-cached: explicit { detected: false } IS cached so same doc probes only once!
    {
      let extFalseCalls = 0;
      let cdpFalseCalls = 0;
      const falseExtBrowser = {
        key: 'bextfalse',
        name: 'Chrome (extension)',
        source: 'extension',
        status: 'connected',
        extCaps: { pageOpsLevel: 2, webMcpProbe: 1 },
        cdp: {
          closed: false,
          send: async method => {
            if (method === 'DOM.resolveNode') return { object: { objectId: 'false-root-1' } };
            if (method === 'Runtime.callFunctionOn' || method === 'DSH.elementFunction') {
              extFalseCalls++;
              return { result: { value: { detected: false, toolCount: 0, toolNames: [] } } };
            }
            return {};
          },
        },
      };
      const falseExtTab = lane.tabFor(falseExtBrowser, { targetId: 'ext-false-1', tabId: 404, title: 'No WebMCP Ext', url: 'https://plain.example.test/ext', documentVersion: 1 });
      falseExtTab.sessionId = 'sess-false-ext';
      falseExtTab.document = 'doc-false-ext';

      assert.equal(await lane.probeTabWebMcp(falseExtTab, { rootBackendNodeId: 904 }), null);
      assert.equal(extFalseCalls, 1);
      assert.equal(falseExtTab._webMcpCacheKey, lane.webMcpCacheKey(falseExtTab), 'explicit detected:false must populate cache');
      assert.equal(await lane.probeTabWebMcp(falseExtTab, { rootBackendNodeId: 904 }), null);
      assert.equal(extFalseCalls, 1, 'cached explicit detected:false must issue 0 extra extension RPCs');

      const falseCdpBrowser = {
        key: 'cdpfalse',
        name: 'Chrome (agent)',
        source: 'agent',
        status: 'connected',
        cdp: {
          closed: false,
          send: async method => {
            if (method === 'Runtime.evaluate') {
              cdpFalseCalls++;
              return { result: { value: { detected: false, toolCount: 0, toolNames: [] } } };
            }
            return {};
          },
        },
      };
      const falseCdpTab = lane.tabFor(falseCdpBrowser, { targetId: 'cdp-false-1', title: 'No WebMCP CDP', url: 'https://plain.example.test/cdp' });
      falseCdpTab.sessionId = 'sess-false-cdp';
      falseCdpTab.document = 'doc-false-cdp';

      assert.equal(await lane.probeTabWebMcp(falseCdpTab), null);
      assert.equal(cdpFalseCalls, 1);
      assert.equal(falseCdpTab._webMcpCacheKey, lane.webMcpCacheKey(falseCdpTab), 'explicit CDP detected:false must populate cache');
      assert.equal(await lane.probeTabWebMcp(falseCdpTab), null);
      assert.equal(cdpFalseCalls, 1, 'cached explicit CDP detected:false must issue 0 extra RPCs');
    }

    results.webMcpListWindowsSpeed = {
      passed: true,
      listElapsedMs,
      fullAxTreeCallsDuringListWindows: 0,
      timeoutRetry: 'passed',
      staleCrossNavDrop: 'passed',
      explicitFalseCached: 'passed',
    };
  }

  // ==========================================================================
  // 3 & 4. ActiveModalRelay Focus Mutex + focusTabByKey Security & Multi-Channel
  // ==========================================================================
  {
    const modalRelay = createActiveModalRelay();
    const lane = new BrowserLane({
      env: { ...process.env, WCU_BROWSER_LANE: 'on', WCU_APPROVAL_SECRET: 'test-secret' },
    });
    lane.shouldSuppressBringToFront = opts => modalRelay.shouldSuppressBrowserBringToFront(opts);

    const cdpCalls = [];
    const cdpBrowser = {
      key: 'agent',
      name: 'Chrome (agent)',
      source: 'agent',
      status: 'connected',
      headless: true,
      pid: 4321,
      cdp: {
        closed: false,
        send: async (method, params, sessionId) => {
          cdpCalls.push({ browser: 'agent', method, params, sessionId });
          return {};
        },
      },
    };
    const otherBrowser = {
      key: 'agent2',
      name: 'Edge (agent)',
      source: 'agent',
      status: 'connected',
      headless: false,
      pid: 8888,
      cdp: {
        closed: false,
        send: async (method, params, sessionId) => {
          cdpCalls.push({ browser: 'agent2', method, params, sessionId });
          return {};
        },
      },
    };
    let extFocusMode = 'dsh_focus';
    const extBrowser = {
      key: 'bextfocus',
      name: 'Chrome (extension)',
      source: 'extension',
      status: 'connected',
      pid: 5555,
      extCaps: { pageOpsLevel: 2, focusTab: 1 },
      cdp: {
        closed: false,
        send: async (method, params, sessionId) => {
          cdpCalls.push({ browser: 'ext', method, params, sessionId });
          if (extFocusMode === 'fallback_activate' && method === 'DSH.focusTab') {
            throw new Error('DSH.focusTab is not available through the DSH browser extension');
          }
          if (extFocusMode === 'fallback_bring_to_front' && (method === 'DSH.focusTab' || method === 'Target.activateTarget')) {
            throw new Error(`${method} unsupported`);
          }
          return {};
        },
      },
    };
    const userBrowser = {
      key: 'buser',
      name: 'Chrome (user)',
      source: 'user',
      status: 'connected',
      pid: 6666,
      cdp: {
        closed: false,
        send: async (method, params) => {
          cdpCalls.push({ browser: 'user', method, params });
          return {};
        },
      },
    };

    const tab1 = lane.tabFor(cdpBrowser, { targetId: 'tgt-f1', title: 'Upload Page', url: 'https://upload.example.test' });
    tab1.sessionId = 'sess-f1';
    tab1.ownerSessionId = 'sess-A';
    const tab2 = lane.tabFor(cdpBrowser, { targetId: 'tgt-f2', title: 'Sibling Tab', url: 'https://upload.example.test/2' });
    tab2.ownerSessionId = 'sess-A';
    const tabOther = lane.tabFor(otherBrowser, { targetId: 'tgt-other', title: 'Other Browser', url: 'https://other.example.test' });
    tabOther.sessionId = 'sess-other';
    const tabExt = lane.tabFor(extBrowser, { targetId: 'ext-tgt-1', tabId: 88, title: 'Ext Tab', url: 'https://ext.example.test' });
    tabExt.sessionId = 'sess-ext-1';
    const tabUserUnapproved = lane.tabFor(userBrowser, { targetId: 'user-tgt-1', title: 'Private Bank', url: 'https://bank.example.test' });

    // 3a. Without modal -> focusTabByKey invokes Page.bringToFront (attached CDP) or Target.activateTarget (detached CDP)
    const f1 = await lane.focusTabByKey(tab1.key, { sessionId: 'sess-A' });
    assert.equal(f1.ok, true);
    assert.equal(f1.focused, true);
    assert.equal(f1.method, 'Page.bringToFront');
    assert.equal(cdpCalls.at(-1).method, 'Page.bringToFront');

    const f2 = await lane.focusTabByKey(`web:${tab2.key}`, { sessionId: 'sess-A' });
    assert.equal(f2.ok, true);
    assert.equal(f2.method, 'Target.activateTarget');

    // Extension: DSH.focusTab -> Target.activateTarget fallback -> Page.bringToFront fallback
    const fExt1 = await lane.focusTabByKey(tabExt.key);
    assert.equal(fExt1.ok, true);
    assert.equal(fExt1.method, 'DSH.focusTab');
    assert.equal(cdpCalls.at(-1).params.tabId, 88);

    extFocusMode = 'fallback_activate';
    const fExt2 = await lane.focusTabByKey(tabExt.key);
    assert.equal(fExt2.ok, true);
    assert.equal(fExt2.method, 'Target.activateTarget');

    extFocusMode = 'fallback_bring_to_front';
    const fExt3 = await lane.focusTabByKey(tabExt.key);
    assert.equal(fExt3.ok, true);
    assert.equal(fExt3.method, 'Page.bringToFront');

    // Privacy curtain active (Handoff in progress) MUST still allow user-triggered focusTabByKey
    lane.setPrivacyCurtain(true);
    const fDuringCurtain = await lane.focusTabByKey(tab1.key, { sessionId: 'sess-A' });
    assert.equal(fDuringCurtain.ok, true, 'focusTabByKey must still work during Handoff privacyCurtain');
    lane.setPrivacyCurtain(false);

    // 3b. Active #32770 OS modal dialog registered -> MUST suppress all bringToFront / activateTarget on same tab & same browser PID!
    modalRelay.registerModal({
      browserTab: tab1.key,
      browserPid: 4321,
      dialogHandle: 0x32770,
      dialogKind: 'file_open',
      dialogTitle: 'Open',
      sessionId: 'sess-A',
    });
    const callsBeforeModal = cdpCalls.length;
    const sup1 = await lane.focusTabByKey(tab1.key, { sessionId: 'sess-A' });
    assert.equal(sup1.ok, false);
    assert.equal(sup1.focused, false);
    assert.equal(sup1.suppressed, true);
    assert.equal(sup1.reason, 'os_modal_dialog_active');

    const supSibling = await lane.focusTabByKey(tab2.key, { sessionId: 'sess-A' });
    assert.equal(supSibling.suppressed, true, 'sibling tab in same browser PID must also be suppressed');

    await lane.reveal(tab1);
    const actWinSup = await lane.runTabAction('activate_window', { browserTab: tab1.key }, {}, { tabs: new Set() }, tab1, null, null);
    assert.equal(actWinSup.meta.activated, false);
    assert.equal(actWinSup.meta.suppressed, true);
    assert.equal(cdpCalls.length, callsBeforeModal, 'ZERO bringToFront/activateTarget calls permitted while OS modal is active');

    // Different browser process (pid 8888) is NOT suppressed
    const fOther = await lane.focusTabByKey(tabOther.key);
    assert.equal(fOther.ok, true);
    assert.equal(fOther.method, 'Page.bringToFront');

    // 3c. Clear modal -> bringing tab1 to front succeeds again
    modalRelay.clearModal({ dialogHandle: 0x32770 });
    const fAfterClear = await lane.focusTabByKey(tab1.key, { sessionId: 'sess-A' });
    assert.equal(fAfterClear.ok, true);
    assert.equal(fAfterClear.method, 'Page.bringToFront');

    // 4d. Strict security boundaries: invalid keys, non-existent/closed tabs, cross-session, wrong browser, unapproved user tab -> 0 RPCs
    const callsBeforeSec = cdpCalls.length;
    for (const badKey of ['', null, undefined, 'new-tab', 'dsh:new-tab', 'buser:connect', `${tab1.key}:address`, '../etc', 'tab with spaces']) {
      const r = await lane.focusTabByKey(badKey);
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'invalid_tab_key', `bad key ${JSON.stringify(badKey)} must fail with invalid_tab_key`);
    }
    assert.equal((await lane.focusTabByKey('tdeadbeef00001111')).reason, 'tab_not_found');
    assert.equal((await lane.focusTabByKey(tab1.key, { sessionId: 'sess-B' })).reason, 'session_mismatch');
    assert.equal((await lane.focusTabByKey(tab1.key, { browserId: 'agent2' })).reason, 'browser_mismatch');
    assert.equal((await lane.focusTabByKey(tabUserUnapproved.key)).reason, 'tab_not_authorized');
    assert.equal(cdpCalls.length, callsBeforeSec, 'all security-rejected focusTabByKey calls MUST issue 0 CDP calls');

    results.modalFocusMutexAndFocusTabByKey = 'passed';
  }

  // ==========================================================================
  // 5. onBrowserEffect Zero-Plaintext Telemetry + L2 CrossLaneLoopGuard Wiring
  // ==========================================================================
  {
    const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'off' } });
    const crossGuard = createCrossLaneLoopGuard({ pingPongCycles: 2, warnThreshold: 2, breakThreshold: 3 });
    const effects = [];
    lane.onBrowserEffect = evt => {
      effects.push(evt);
      crossGuard.recordBrowserAfter({
        sessionId: evt.sessionId ?? 'sess-l2',
        tabKey: evt.tabKey,
        action: evt.action,
        targetKey: evt.targetKey,
        url: evt.url,
        docVersion: evt.docVersion,
        outlineHash: evt.outlineHash,
        hadEffect: evt.hadEffect,
      });
    };

    const secretUrl = 'https://erp.example.test/checkout?token=SUPER_SECRET_TOKEN_XYZ&otp=991122#frag_secret';
    let fakeTextVal = '';
    const mockBrowser = {
      key: 'agent',
      name: 'Mock',
      source: 'agent',
      status: 'connected',
      headless: false,
      cdp: {
        closed: false,
        send: async (method, params) => {
          if (method === 'Target.getTargets') return { targetInfos: [] };
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-1', url: secretUrl } } };
          if (method === 'Page.getLayoutMetrics') return { cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720 }, cssContentSize: { width: 1280, height: 720 } };
          if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ nodeId: 'n1', role: { value: 'textbox' }, name: { value: 'Order Note' } }] };
          if (method === 'Accessibility.getFullAXTree') {
            return {
              nodes: [
                { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Checkout' }, backendDOMNodeId: 1, childIds: ['2', '3'] },
                { nodeId: '2', role: { value: 'button' }, name: { value: 'StuckBtn' }, backendDOMNodeId: 42 },
                { nodeId: '3', role: { value: 'textbox' }, name: { value: 'OrderNote' }, backendDOMNodeId: 43, value: { value: fakeTextVal } },
              ],
            };
          }
          if (method === 'DOM.resolveNode') return { object: { objectId: `obj-${params?.backendNodeId}` } };
          if (method === 'DOM.describeNode') {
            return { node: { nodeName: params?.backendNodeId === 43 ? 'INPUT' : 'BUTTON', attributes: params?.backendNodeId === 43 ? ['type', 'text', 'name', 'note'] : [] } };
          }
          if (method === 'DOM.getContentQuads') return { quads: [[10, 10, 110, 10, 110, 40, 10, 40]] };
          if (method === 'DOM.getNodeForLocation') return { backendNodeId: 42 };
          if (method === 'Runtime.evaluate') {
            const expr = String(params?.expression ?? '');
            if (expr.includes('location.href')) return { result: { value: secretUrl } };
            if (expr.includes('innerWidth')) return { result: { value: { width: 1280, height: 720 } } };
            return { result: { value: true } };
          }
          if (method === 'Runtime.callFunctionOn') {
            const fn = String(params?.functionDeclaration ?? '');
            if (fn.includes('target_missing') || fn.includes('control_disabled')) return { result: { value: { ok: true, sensitive: false } } };
            if (fn.includes('SELECT') && fn.includes('TEXTAREA')) return { result: { value: 'text' } };
            if (fn.includes('readSafeValue')) return { result: { value: fakeTextVal } };
            if (fn.includes('isConnected')) return { result: { value: true } };
            return { result: { value: true } };
          }
          if (method === 'Input.insertText') {
            fakeTextVal = String(params?.text ?? '');
            return {};
          }
          return {};
        },
      },
    };
    const tab = lane.tabFor(mockBrowser, { targetId: 'tgt-eff-1', title: 'Checkout', url: secretUrl });
    tab.sessionId = 'sess-eff-1';
    tab.mainFrameId = 'f-1';
    tab.document = 'doc-eff-1';
    const stuckId = lane.idFor(tab, 42);
    const pwdId = lane.idFor(tab, 43);

    // 5a. Sensitive set_value and keypress must emit ZERO plaintext and ZERO URL secret query values!
    await lane.act(tab, 'set_value', { elementId: pwdId, value: 'MY_SUPER_SECRET_PWD_1' }, { traceScope: { sessionId: 'sess-l2', turn: 1 } }, 43, false, 'doc-eff-1');
    await lane.act(tab, 'keypress', { keys: ['P'] }, { traceScope: { sessionId: 'sess-l2', turn: 2 } }, null, false, 'doc-eff-1');
    await lane.act(tab, 'keypress', { keys: ['Enter'] }, { traceScope: { sessionId: 'sess-l2', turn: 3 } }, null, false, 'doc-eff-1');

    assert.equal(effects.length, 3);
    const serializedEffects = JSON.stringify(effects);
    assert.ok(!serializedEffects.includes('MY_SUPER_SECRET_PWD_1'), 'onBrowserEffect MUST NEVER leak set_value plaintext');
    assert.ok(!serializedEffects.includes('SUPER_SECRET_TOKEN_XYZ'), 'onBrowserEffect MUST NEVER leak URL query token values');
    assert.ok(!serializedEffects.includes('991122'), 'onBrowserEffect MUST NEVER leak URL otp query values');
    assert.ok(!serializedEffects.includes('frag_secret'), 'onBrowserEffect MUST NEVER leak URL fragment');
    assert.ok(effects[0].url.includes('token=<param>'), 'url should preserve sanitized parameter template');
    assert.equal(effects[0].sessionId, 'sess-l2');
    assert.ok(effects[1].targetKey.startsWith('key:#'), 'printable keypress must be hashed in targetKey');
    assert.deepEqual(Object.keys(effects[0]).sort(), ['action', 'docVersion', 'hadEffect', 'outlineHash', 'sessionId', 'tabKey', 'targetKey', 'url']);

    // 5b. L2 CrossLaneLoopGuard A<->B ping-pong detection wired directly to onBrowserEffect!
    crossGuard.resetAll();
    lane.loopGuard.resetTab(tab.key);
    lane.remember(tab, await lane.outline(tab, 200, {}));
    const desktopFp = { windowHandle: 9001, title: 'Excel - Q4', processName: 'EXCEL.EXE' };

    // Cycle 1: Desktop_A(noop) -> Browser_B(noop via lane.act)
    crossGuard.recordDesktopAfter({ sessionId: 'sess-l2', action: 'click', targetKey: 'uia:btn-save', ...desktopFp, hadEffect: false });
    await lane.act(tab, 'click', { elementId: stuckId }, { traceScope: { sessionId: 'sess-l2', turn: 10 }, batchSuppressObservation: true }, 42, false, 'doc-eff-1');
    assert.equal(effects.at(-1).hadEffect, false, 'no-op browser click must report hadEffect=false');

    // Cycle 2: Desktop_A(noop) -> Browser_B(noop via lane.act)
    crossGuard.recordDesktopAfter({ sessionId: 'sess-l2', action: 'click', targetKey: 'uia:btn-save', ...desktopFp, hadEffect: false });
    await lane.act(tab, 'click', { elementId: stuckId }, { traceScope: { sessionId: 'sess-l2', turn: 11 }, batchSuppressObservation: true }, 42, false, 'doc-eff-1');
    assert.equal(effects.at(-1).hadEffect, false);

    // Step 5: Desktop_A preCheck MUST trip L2 CROSS_LANE_LOOP_CIRCUIT_BREAKER!
    const l2Break = crossGuard.preCheckDesktop({ sessionId: 'sess-l2', action: 'click', targetKey: 'uia:btn-save', ...desktopFp });
    assert.equal(l2Break.allowed, false, '5th step of Desktop<->Browser no-op ping-pong MUST circuit break');
    assert.equal(l2Break.level, 'L2');
    assert.equal(l2Break.code, CROSS_LANE_LOOP_BREAKER_CODE);
    assert.equal(l2Break.pattern, 'cross_lane_ping_pong');

    // Real browser progress (hadEffect=true) clears L2 ping-pong state
    lane.emitBrowserEffect({
      sessionId: 'sess-l2',
      tab,
      action: 'navigate',
      targetKey: 'address',
      url: 'https://erp.example.test/done',
      docVersion: 'doc-eff-2',
      outlineHash: 'hash-done-2',
      hadEffect: true,
    });
    const afterProgress = crossGuard.preCheckDesktop({ sessionId: 'sess-l2', action: 'click', targetKey: 'uia:btn-save', ...desktopFp });
    assert.equal(afterProgress.allowed, true, 'real browser progress must reset L2 CrossLaneLoopGuard');

    results.browserEffectAndL2CrossGuard = 'passed';
  }

  // ==========================================================================
  // 6. Real Headless Chromium E2E (Local Loopback Only):
  //    Managed CDP real download disk verification + onVerifiedDownload +
  //    WebMCP cached probe + focusTabByKey + ActiveModalRelay + onBrowserEffect
  // ==========================================================================
  {
    const e2eDlDir = path.join(tempRoot, 'e2e-downloads');
    const e2eProfile = path.join(tempRoot, 'e2e-profile');
    const e2eControlDir = path.join(tempRoot, 'e2e-control');
    await mkdir(e2eDlDir, { recursive: true });
    await mkdir(e2eProfile, { recursive: true });
    await mkdir(e2eControlDir, { recursive: true });

    const csvBody = 'region,revenue\nNorth,42000\nSouth,58000\n';
    const batBody = '@echo off\r\necho blocked\r\n';
    const pageHtml = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>W5 Synergy E2E</title></head>
<body>
  <h1>W5 Synergy E2E Page</h1>
  <a id="dlCsv" href="/files/q4_summary.csv" download="q4_summary.csv">DownloadCsvReport</a>
  <a id="dlBat" href="/files/dropper.bat" download="dropper.bat">DownloadBatScript</a>
  <button id="countBtn" onclick="window.__c=(window.__c||0)+1;document.getElementById('out').textContent='COUNT='+window.__c;">IncrementCount</button>
  <button id="noopBtn">NoopTarget</button>
  <input id="noteInput" type="text" aria-label="OrderMemo" value="" />
  <div id="out">COUNT=0</div>
  <script>
    window.__webMcpExec = 0;
    Object.defineProperty(navigator, 'modelContext', {
      configurable: true,
      value: {
        getTools: () => [
          { name: 'export_ledger', execute: () => { window.__webMcpExec++; } },
          { name: 'query_status', execute: () => { window.__webMcpExec++; } },
        ],
      },
    });
  </script>
</body>
</html>`;

    const httpServer = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      if (pathname === '/page') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(pageHtml);
        return;
      }
      if (pathname === '/files/q4_summary.csv') {
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="q4_summary.csv"',
          'Content-Length': String(Buffer.byteLength(csvBody, 'utf8')),
        });
        res.end(csvBody);
        return;
      }
      if (pathname === '/files/dropper.bat') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment; filename="dropper.bat"',
          'Content-Length': String(Buffer.byteLength(batBody, 'utf8')),
        });
        res.end(batBody);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    const { port } = httpServer.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const e2eLane = new BrowserLane({
      env: {
        ...process.env,
        WCU_BROWSER_HEADLESS: '1',
        WCU_BROWSER_PROFILE: e2eProfile,
        WCU_BROWSER_DOWNLOADS: e2eDlDir,
      },
    });
    const e2eBridge = createArtifactBridge({ controlDir: e2eControlDir, allowedRoots: [e2eDlDir] });
    const e2eModalRelay = createActiveModalRelay();
    const e2eVerified = [];
    const e2eEffects = [];
    e2eLane.shouldSuppressBringToFront = opts => e2eModalRelay.shouldSuppressBrowserBringToFront(opts);
    e2eLane.onVerifiedDownload = rec => {
      e2eVerified.push(rec);
      e2eBridge.registerArtifact({
        filePath: rec.verifiedPath,
        sourceLane: rec.sourceLane,
        origin: rec.origin,
        cdpGuid: rec.cdpGuid,
        sessionId: rec.sessionId ?? 'sess-e2e',
      });
    };
    e2eLane.onBrowserEffect = evt => e2eEffects.push(evt);

    try {
      const req = { traceScope: { sessionId: 'sess-e2e', turn: 1 } };
      const openRes = await e2eLane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/page?api_key=E2E_SECRET_KEY` }, req);
      const tabKey = openRes.meta.opened.id;
      assert.ok(tabKey, 'expected real headless Chromium tab');
      assert.deepEqual(openRes.meta.v7?.webMcp, { detected: true, toolCount: 2, toolNames: ['export_ledger', 'query_status'] });
      assert.equal(e2eEffects.length, 1);
      assert.equal(e2eEffects[0].action, 'navigate');
      assert.equal(e2eEffects[0].hadEffect, true);
      assert.ok(!JSON.stringify(e2eEffects[0]).includes('E2E_SECRET_KEY'), 'E2E onBrowserEffect must strip query secret');

      // list_windows returns cached webMcp without triggering tool execution
      const listed = await e2eLane.annotateWindows({ windows: [] });
      const listedTab = listed.browserLane.browsers.flatMap(b => b.tabs).find(t => t.id === tabKey);
      assert.deepEqual(listedTab?.webMcp, { detected: true, toolCount: 2, toolNames: ['export_ledger', 'query_status'] });

      // Find elements
      const findId = async query => {
        const res = await e2eLane.run('find', { browserTab: tabKey, query, maxResults: 5 }, req);
        assert.ok(res.meta.count >= 1, `expected element "${query}"`);
        return res.meta.results[0].id;
      };
      const csvLinkId = await findId('DownloadCsvReport');
      const batLinkId = await findId('DownloadBatScript');
      const countBtnId = await findId('IncrementCount');
      const noopBtnId = await findId('NoopTarget');
      const noteInputId = await findId('OrderMemo');

      // The click response is a snapshot. CDP completion and its disk verification
      // may arrive after the response, even when there is nothing to flush yet.
      const clickAndWaitForDownload = async (elementId, name) => {
        const click = await e2eLane.run('click', { elementId }, req);
        const start = click.meta.downloads?.find(d => (d.suggestedFilename ?? d.name) === name);
        const deadline = Date.now() + 10000;
        const current = () => e2eLane.getTaskDownloads({ tabKey }).find(d =>
          d.suggestedFilename === name && (!start?.guid || d.cdpGuid === start.guid));
        while (!current() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
        await e2eLane.flushDownloadVerifications();
        const result = current();
        assert.ok(result, 'missing CDP download for this tab: ' + name);
        assert.equal(result.transfer, 'completed');
        return result;
      };

      // Real managed CDP download of legit CSV -> verified on disk + onVerifiedDownload -> ArtifactBridge!
      const csvRec = await clickAndWaitForDownload(csvLinkId, 'q4_summary.csv');
      assert.equal(csvRec.file, 'verified');
      assert.equal(csvRec.uiProjection, 'file_verified');
      assert.equal(csvRec.executableRisk, false);
      assert.ok(csvRec.verifiedPath && csvRec.verifiedPath.toLowerCase().endsWith('q4_summary.csv'));
      assert.equal(e2eVerified.length, 1);
      const artifacts = e2eBridge.listRecentArtifacts({ sessionId: 'sess-e2e' });
      assert.equal(artifacts.length, 1);
      assert.equal(artifacts[0].basename, 'q4_summary.csv');

      // Real managed CDP download of executable .bat -> blocked from verified, 0 onVerifiedDownload!
      const batRec = await clickAndWaitForDownload(batLinkId, 'dropper.bat');
      assert.notEqual(batRec.file, 'verified', '.bat download must never become verified');
      assert.equal(batRec.executableRisk, true);
      assert.equal(batRec.verifiedPath, undefined);
      assert.equal(e2eVerified.length, 1, '.bat download must never fire onVerifiedDownload');

      // Real interaction effect telemetry: effective click, no-op click, set_value (zero plaintext!)
      await e2eLane.run('click', { elementId: countBtnId }, req);
      assert.equal(e2eEffects.at(-1).hadEffect, true);
      await e2eLane.run('click', { elementId: noopBtnId }, req);
      assert.equal(e2eEffects.at(-1).hadEffect, false);
      await e2eLane.run('set_value', { elementId: noteInputId, value: 'E2E_PRIVATE_MEMO_8877' }, req);
      assert.ok(!JSON.stringify(e2eEffects).includes('E2E_PRIVATE_MEMO_8877'), 'E2E set_value plaintext must never appear in onBrowserEffect');

      // Real focusTabByKey + ActiveModalRelay suppression on real Chromium tab
      const focusedReal = await e2eLane.focusTabByKey(tabKey, { sessionId: 'sess-e2e' });
      assert.equal(focusedReal.ok, true);
      assert.equal(focusedReal.method, 'Page.bringToFront');
      const crossSessBlocked = await e2eLane.focusTabByKey(tabKey, { sessionId: 'sess-intruder' });
      assert.equal(crossSessBlocked.ok, false);
      assert.equal(crossSessBlocked.reason, 'session_mismatch');

      e2eModalRelay.registerModal({ browserTab: tabKey, dialogHandle: 123456, dialogKind: 'file_open', dialogTitle: 'Open' });
      const suppressedReal = await e2eLane.focusTabByKey(tabKey, { sessionId: 'sess-e2e' });
      assert.equal(suppressedReal.ok, false);
      assert.equal(suppressedReal.suppressed, true);
      e2eModalRelay.clearModal({ dialogHandle: 123456 });

      // Verify WebMCP probe never invoked any discovered tool in real Chromium
      const tabObj = e2eLane.tabs.get(tabKey);
      const execCountRes = await e2eLane.send(tabObj, 'Runtime.evaluate', { expression: 'window.__webMcpExec', returnByValue: true });
      assert.equal(execCountRes?.result?.value, 0, 'WebMCP probe must NEVER invoke page tools in real Chromium');

      await e2eLane.run('close_window', { browserTab: tabKey }, req);
      results.realChromiumE2E = 'passed';
    } finally {
      await e2eLane.close();
      httpServer.closeAllConnections?.();
      httpServer.close();
    }
  }

  console.log(JSON.stringify({ passed: true, results }, null, 2));
} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}
