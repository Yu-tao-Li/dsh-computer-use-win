import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { McpTestClient } from './mcp-test-client.mjs';

const dir = await mkdtemp(path.join(os.tmpdir(), 'wcu-test-cases-'));
let variant = 'original',
  clicks = 0,
  outcome = 'Settings saved';
const site = http.createServer((req, res) => {
  // The page shows what the server says the save did. An empty answer is a
  // save that fails silently and leaves the message the page already shows.
  if (req.url === '/clicked') {
    clicks++;
    res.end(variant === 'wrong' ? 'Could not save' : outcome);
    return;
  }
  const button =
    "<button onclick=\"fetch('/clicked').then(r=>r.text()).then(t=>{if(t)document.querySelector('h2').textContent=t})\">Save</button>";
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(
    '<title>Case fixture</title><main style="margin-left:' +
      (variant === 'moved' ? 250 : 0) +
      'px"><label>City<input></label>' +
      button +
      (variant === 'two' ? button : '') +
      '<h2>' +
      (variant === 'stale' ? 'Settings saved' : 'Ready') +
      '</h2></main>'
  );
});
await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + site.address().port + '/settings';
const launch = (extraEnv = {}) =>
  new McpTestClient(process.execPath, [path.resolve(import.meta.dirname, '../mcp/server.mjs')], {
    env: {
      ...process.env,
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_TEST_CASE_DIR: path.join(dir, 'cases'),
      WCU_BROWSER_HEADLESS: '1',
      WCU_COMPUTER_USE_ENABLED: '0',
      WCU_BROWSER_ENABLED: '1',
      WCU_BROWSER_APP: 'chrome',
      WCU_BROWSER_PROFILE: path.join(dir, 'browser'),
      WCU_TOOL_MODE: 'full',
      ...extraEnv
    }
  });
let client = launch();
async function invoke(name, args = {}, failure = false) {
  const result = await client.call('windows_computer_use_' + name, args);
  const message = result.content[0].text;
  assert.equal(!!result.isError, failure, message);
  return JSON.parse(message);
}
const openPage = async (address = url) =>
  (await invoke('set_value', { elementId: 'new-tab', value: address })).opened.id;
const name = 'Save preferences';
const steps = [
  { action: 'set_value', name: 'City', controlType: 'Edit', parameter: 'city' },
  { action: 'invoke', name: 'Save', controlType: 'Button' },
  { action: 'expect', name: 'Settings saved', controlType: 'heading' }
];
const run = (browserTab, failed = false) =>
  invoke(
    'batch',
    { browserTab, testCase: { operation: 'run', name, values: { city: 'private test input' } } },
    failed
  );
try {
  await client.init();
  const tab = await openPage();
  const save = () => invoke('batch', { browserTab: tab, testCase: { operation: 'save', name, steps } });
  const initial = await invoke(
    'batch',
    { browserTab: tab, testCase: { operation: 'save', name, steps } },
    true
  );
  assert.equal(initial.reason, 'expectationNotMet');
  const button = (await invoke('find', { browserTab: tab, query: 'Save', controlType: 'Button' }))
    .results[0];
  await invoke('invoke', { elementId: button.id });
  const saved = await save();
  assert.equal(saved.actionsReplayed, 0);
  assert.equal(clicks, 1);
  const md = await readFile(saved.file, 'utf8');
  assert.ok(path.basename(saved.file).includes('Save-preferences'));
  assert.ok(
    md.includes('2. invoke') &&
      md.includes('Settings saved') &&
      !md.includes(button.id) &&
      !md.includes('private test input')
  );
  const existing = await invoke(
    'batch',
    { browserTab: tab, testCase: { operation: 'save', name, steps } },
    true
  );
  assert.match(existing.reason, /TEST_CASE_EXISTS/);
  const replaced = await invoke('batch', {
    browserTab: tab,
    testCase: { operation: 'save', name, steps, replace: true }
  });
  assert.equal(replaced.file, saved.file);
  assert.equal(clicks, 1);
  client.close();
  client = launch();
  await client.init();
  assert.deepEqual((await invoke('batch', { testCase: { operation: 'list' } })).cases, [name]);
  assert.deepEqual(
    (await invoke('batch', { testCase: { operation: 'show', name } })).definition.steps,
    steps
  );
  const missingTab = await openPage();
  const missing = await invoke(
    'batch',
    { browserTab: missingTab, testCase: { operation: 'run', name } },
    true
  );
  assert.match(missing.reason, /Supply a string for city/);
  assert.equal(clicks, 1);
  variant = 'moved';
  const movedTab = await openPage();
  const moved = await run(movedTab);
  assert.equal(moved.completed, 3);
  // Three control lookups, and one check that the result is not showing yet.
  assert.deepEqual(moved.observations, { find: 4, ocr: 0, wait_for: 0 });
  assert.equal(clicks, 2);
  // A result already showing before the step that should produce it proves
  // nothing. The same page again, now with a save that fails silently:
  outcome = '';
  const rerun = await run(movedTab, true);
  assert.equal(rerun.reason, 'checkpointAlreadyPresent');
  assert.equal(rerun.step, 3);
  assert.equal(rerun.expected, 'Settings saved');
  assert.match(rerun.hint, /already showing/);
  // A fresh page that shows an old message when it loads:
  variant = 'stale';
  const old = await run(await openPage(), true);
  assert.equal(old.reason, 'checkpointAlreadyPresent');
  assert.equal(clicks, 2, 'Neither run pressed Save');
  outcome = 'Settings saved';
  variant = 'two';
  const ambiguous = await run(await openPage(), true);
  assert.equal(ambiguous.step, 2);
  assert.equal(ambiguous.reason, 'ambiguous');
  assert.equal(clicks, 2);
  variant = 'wrong';
  const wrong = await run(await openPage(), true);
  assert.equal(wrong.step, 3);
  assert.equal(wrong.reason, 'expectationNotMet');
  assert.equal((await run(await openPage(url + '-other'), true)).reason, 'targetChanged');
  assert.equal(clicks, 3);
  client.close();
  client = launch({ WCU_ENABLED_TOOLS: JSON.stringify(['batch', 'find', 'set_value', 'tools']) });
  await client.init();
  const denied = await run(await openPage(), true);
  assert.match(denied.reason, /TOOL_DISABLED_IN_SETTINGS/);
  assert.equal(clicks, 3);
  await writeFile(saved.file, 'incomplete');
  assert.equal((await invoke('batch', { testCase: { operation: 'list' } })).skipped, 1);
  console.log(
    JSON.stringify({
      passed: true,
      savedWithoutRepeating: true,
      replayReads: moved.observations,
      disabledActionStopped: true,
      staleResultStopped: true,
      freshServer: true,
      moved: true,
      duplicateStopped: true,
      wrongResultStopped: true,
      targetMismatch: true,
      parameterNotSaved: true
    })
  );
} finally {
  client.close();
  site.closeAllConnections();
  await new Promise((resolve) => site.close(resolve));
}
