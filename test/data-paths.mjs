import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pluginDataRoot } from '../mcp/data-paths.mjs';
import { extensionPaths, installExtensionHost } from '../mcp/browser-extension-install.mjs';
import { BrowserLane } from '../mcp/browser.mjs';
import { appForUrl, readApp, saveNote } from '../mcp/experience.mjs';
import { makePrivateTemp } from './private-temp.mjs';

// pluginDataRoot() returns the real path, with 8.3 short names such as
// RUNNER~1 in %TEMP% expanded, so the expected paths start from it too.
const scratch = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'wcu-paths-')));
makePrivateTemp(scratch);
const home = path.join(scratch, 'user');
const local = path.join(home, 'AppData', 'Local');
Object.assign(process.env, { USERPROFILE: home, LOCALAPPDATA: local });
delete process.env.DSH_HOME;
delete process.env.WCU_EXPERIENCE_DIR;
const folder = 'dsh-computer-use-win';
const legacy = path.join(local, folder);
const dshHome = path.join(home, '.dsh');
const preferred = path.join(dshHome, folder);
const app = appForUrl('https://example.org/');
const pluginRoot = path.resolve(import.meta.dirname, '..');
let registeredManifest;
const installation = {pluginRoot, native:false, browsers:['edge'], reg:async (operation, ...args) => {
  if (operation === 'add') registeredManifest = args[args.indexOf('/d') + 1];
  return {status:0, stdout:registeredManifest ? 'REG_SZ  ' + registeredManifest : ''};
}};

function checkRoot(expected) {
  assert.equal(pluginDataRoot(), expected);
  assert.equal(extensionPaths().base, expected);
  assert.equal(new BrowserLane({env: {...process.env, WCU_BROWSER_PROFILE: '', WCU_BROWSER_EXTENSION_PIPE: ''}}).agentDir, path.join(expected, 'agent-browser'));
  execFileSync(process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; . ./scripts/native-loader.ps1; if ((Get-WcuDataRoot) -ne $env:WCU_EXPECTED_ROOT) { throw 'PowerShell chose a different data root' }"
  ], {cwd:pluginRoot, windowsHide:true, env:{...process.env, WCU_EXPECTED_ROOT:expected}});
}

checkRoot(preferred);
assert.equal(existsSync(preferred) || existsSync(legacy), false, 'A lookup creates no plugin data folders');
process.env.DSH_HOME = 'C:relative';
checkRoot(preferred);
process.env.DSH_HOME = path.join(scratch, 'DSH 自定义');
checkRoot(path.join(process.env.DSH_HOME, folder));
await saveNote(app, {text:'First run at a custom DSH home.'});
assert.ok(existsSync(path.join(process.env.DSH_HOME, folder, 'experience')));
assert.equal(existsSync(legacy), false);
delete process.env.DSH_HOME;

// Simulate an upgrade with an unpacked extension and existing user data.
mkdirSync(legacy, {recursive:true});
checkRoot(legacy);
const {note} = await saveNote(app, {text:'Remember this before migration.'});
const before = await installExtensionHost(installation);
assert.equal(registeredManifest, before.manifest);
const secret = readFileSync(before.secretFile);
assert.equal(existsSync(preferred), false, 'Upgrade never creates an empty replacement');

// Move the fixture while offline to a DSH home that itself is a junction.
const volumeFolder = mkdtempSync(path.join(process.env.WCU_TEST_DATA_VOLUME || scratch, 'wcu-迁移 目标-'));
makePrivateTemp(volumeFolder);
symlinkSync(volumeFolder, dshHome, 'junction');
const physical = path.join(realpathSync(volumeFolder), folder);
const copy = spawnSync('robocopy.exe', [legacy, physical, '/E', '/COPY:DATS', '/XJ', '/R:0', '/W:0'], {encoding:'utf8', windowsHide:true});
assert.ifError(copy.error);
assert.ok(copy.status !== null && copy.status < 8, 'Copying the fixture with its NTFS ACLs failed: ' + copy.status);
renameSync(legacy, legacy + '.backup');
symlinkSync(preferred, legacy, 'junction'); // old unpacked browser registration
checkRoot(physical);
assert.equal(realpathSync(preferred), physical);
const after = await installExtensionHost(installation);
assert.equal(registeredManifest, after.manifest);
assert.notEqual(after.manifest, before.manifest);
assert.ok(readFileSync(after.secretFile).equals(secret));
assert.equal(realpathSync(before.extension), realpathSync(after.extension));
assert.equal(after.extension, path.join(preferred, 'browser-extension'), 'The unpacked install keeps its stable path through DSH home');
assert.equal((await readApp(app.key)).notes[0].id, note.id);
assert.equal(JSON.parse(readFileSync(extensionPaths().config)).extensionDir, after.extension);
const freshTarget = path.join(volumeFolder, 'fresh');
mkdirSync(freshTarget);
process.env.DSH_HOME = path.join(home, 'redirected fresh DSH');
symlinkSync(freshTarget, process.env.DSH_HOME, 'junction');
process.env.LOCALAPPDATA = path.join(scratch, 'fresh Local');
checkRoot(path.join(freshTarget, folder));
await saveNote(app, {text:'First write through a cross-drive DSH home.'});
assert.ok(existsSync(path.join(freshTarget, folder, 'experience', 'apps')));
process.env.DSH_HOME = path.join(scratch, 'shared');
const shared = path.join(process.env.DSH_HOME, folder);
mkdirSync(shared, {recursive:true});
execFileSync('icacls.exe', [shared, '/grant', '*S-1-1-0:(OI)(CI)(RX)'], {windowsHide:true});
await assert.rejects(installExtensionHost({pluginRoot, native:false, browsers:[]}), /private NTFS/);
assert.equal(existsSync(extensionPaths().secretFile), false, 'A shared destination never receives a new connector secret');
console.log('PASS fresh and custom homes, legacy upgrade, junction migration (' + path.parse(scratch).root + ' to ' + path.parse(volumeFolder).root + '), native host, saved notes and shared-folder protection');
