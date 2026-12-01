// #115: a temp-file cleanup (Storage Sense, Disk Cleanup, a third-party
// cleaner) deletes %TEMP%\dsh-wcu-control-* while DSH runs. Before, the server
// read the missing settings.json four times a second, logged ENOENT every
// 10 s and skipped the overlay and progress updates until DSH restarted.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicJson, atomicJsonAsync, TakeoverControl } from '../mcp/takeover.mjs';
import { consumeGrant, mintGrant } from '../mcp/policy.mjs';
import { DEFAULT_SETTINGS } from '../mcp/settings.mjs';

const base = mkdtempSync(path.join(os.tmpdir(), 'wcu-control-recovery-'));
try {
  // 1. A write puts a deleted folder back in the same call, sync and async.
  const folder = path.join(base, 'writes');
  atomicJson(path.join(folder, 'a.json'), { a: 1 });
  rmSync(folder, { recursive: true, force: true });
  atomicJson(path.join(folder, 'b.json'), { b: 2 });
  assert.deepEqual(JSON.parse(readFileSync(path.join(folder, 'b.json'), 'utf8')), { b: 2 });
  rmSync(folder, { recursive: true, force: true });
  await atomicJsonAsync(path.join(folder, 'c.json'), { c: 3 });
  assert.deepEqual(JSON.parse(readFileSync(path.join(folder, 'c.json'), 'utf8')), { c: 3 });

  // 2. The server keeps its last settings while the files are gone, says so
  // once, writes its own state file again, and reads DSH's files once back.
  const root = path.join(base, 'dsh-wcu-control-1-x');
  const configFile = path.join(root, 'settings.json'), activityFile = path.join(root, 'activity.json'), stateFile = path.join(root, 'state.json');
  atomicJson(configFile, { ...DEFAULT_SETTINGS, indicatorIdleMs: 300 });
  atomicJson(activityFile, { active: false, locale: 'en' });
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => { lines.push(String(chunk)); return true; };
  const control = new TakeoverControl({ configFile, activityFile, stateFile, testMode: true });
  // No helper process, and no background poll: this test drives sync().
  control.disabledForTest = true; clearTimeout(control.poll); control.pollControls = () => {};
  let presentationErrors = 0;
  const presentationError = control.presentationError.bind(control);
  control.presentationError = error => { presentationErrors++; presentationError(error); };
  try {
    await control.sync();
    assert.equal(control.config.indicatorIdleMs, 300);
    control.persist('fixture');
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).reason, 'fixture');

    rmSync(root, { recursive: true, force: true });
    for (let i = 0; i < 12; i++) await control.sync();
    assert.equal(presentationErrors, 0, 'a missing control file is not a display failure');
    assert.equal(control.config.indicatorIdleMs, 300, 'the last settings stay in use');
    const missing = lines.filter(line => /control file .* is missing/.test(line));
    assert.equal(missing.length, 1, `reported once, not on every poll: ${lines.join('')}`);
    assert.match(missing[0], /settings\.json/);
    assert.equal(lines.filter(line => /ENOENT/.test(line)).length, 0, 'no raw ENOENT lines');
    // The server's own state file is back with its last contents.
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).reason, 'fixture');

    // DSH writes its files again (the adapter does so within 2 s).
    atomicJson(configFile, { ...DEFAULT_SETTINGS, indicatorIdleMs: 450 });
    await control.sync();
    assert.equal(control.config.indicatorIdleMs, 450, 'settings written again are read at once');
    assert.equal(lines.filter(line => /are back/.test(line)).length, 0, 'activity.json is still missing');
    atomicJson(activityFile, { active: false, locale: 'en' });
    await control.sync();
    assert.equal(lines.filter(line => /are back/.test(line)).length, 1);

    // Moving the original file back preserves both its mtime and its size.
    const heldConfig = path.join(base, 'held-settings.json');
    renameSync(configFile, heldConfig);
    await control.sync();
    renameSync(heldConfig, configFile);
    await control.sync();
    assert.equal(control.missingControls.size, 0, 'restoring the same file ends the outage');

    // A second cleanup is reported again.
    rmSync(root, { recursive: true, force: true });
    await control.sync(); await control.sync();
    assert.equal(lines.filter(line => /control file .* is missing/.test(line)).length, 3);
    assert.equal(presentationErrors, 0);
  } finally {
    process.stderr.write = write;
    await control.close();
  }

  // A file deleted between its stat and its read counts as missing too.
  const raceRoot = path.join(base, 'race');
  const raceConfig = path.join(raceRoot, 'settings.json');
  atomicJson(raceConfig, { ...DEFAULT_SETTINGS, indicatorIdleMs: 300 });
  const raced = new TakeoverControl({ configFile: raceConfig, testMode: true });
  raced.disabledForTest = true; clearTimeout(raced.poll); raced.pollControls = () => {};
  try {
    process.stderr.write = () => true;
    const result = await raced.readControlFile(path.join(raceRoot, 'gone.json'), 'settings');
    assert.equal(result, undefined);
    assert.ok(raced.missingControls.has('settings'));
  } finally { process.stderr.write = write; await raced.close(); }

  // An idle replacement worker owns the paused state it read at startup.
  const idleRoot = path.join(base, 'idle-worker');
  const idleFile = path.join(idleRoot, 'state.json');
  atomicJson(idleFile, { paused: true, active: 0, stoppedAt: 57, reason: 'test-stop' });
  const idle = new TakeoverControl({ stateFile: idleFile, testMode: true });
  try {
    const failures = [];
    idle.presentationError = error => failures.push(error.code);
    rmSync(idleRoot, { recursive: true });
    // Temporarily prevent the first write from rebuilding the directory.
    writeFileSync(idleRoot, 'fixture');
    await idle.sync();
    assert.equal(failures.length, 1, 'the first restore actually failed');
    rmSync(idleRoot);
    await idle.sync();
    const restored = JSON.parse(readFileSync(idleFile, 'utf8'));
    assert.equal(restored.paused, true);
    assert.equal(restored.stoppedAt, 57);
    rmSync(idleRoot, { recursive: true });
    writeFileSync(idleRoot, 'fixture');
    idle.persist('updated-while-unavailable');
    assert.equal(failures.length, 2);
    rmSync(idleRoot);
    atomicJson(idleFile, restored);
    await idle.sync();
    assert.equal(JSON.parse(readFileSync(idleFile, 'utf8')).reason, 'updated-while-unavailable');
  } finally { await idle.close(); }

  // 3. Approved actions fail closed while the folder is gone, and work again
  // once the adapter has written it back (it does so with settings.json).
  const ledgerRoot = path.join(base, 'ledger');
  const ledger = path.join(ledgerRoot, 'approval-grants.json');
  const secret = 'fixture-secret', args = { target: 'notepad.exe' };
  atomicJson(ledger, { used: [] });
  rmSync(ledgerRoot, { recursive: true, force: true });
  assert.throws(() => consumeGrant(mintGrant('launch_app', args, secret), 'launch_app', args, secret, new Map(), Date.now(), ledger), /APPROVAL_STATE_UNAVAILABLE/);
  assert.equal(existsSync(ledgerRoot), false, 'the approval check does not recreate the folder itself');
  atomicJson(path.join(ledgerRoot, 'settings.json'), DEFAULT_SETTINGS);
  const grant = mintGrant('launch_app', args, secret), used = new Map();
  assert.equal(consumeGrant(grant, 'launch_app', args, secret, used, Date.now(), ledger), true);
  assert.equal(consumeGrant(grant, 'launch_app', args, secret, new Map(), Date.now(), ledger), false, 'the ledger records the used grant again');

  console.log(JSON.stringify({ passed: true, writesRecreateFolder: true, serverKeepsLastSettings: true, reportedOnce: true, stateWrittenAgain: true, approvalsFailClosedThenRecover: true }));
} finally {
  rmSync(base, { recursive: true, force: true });
}
