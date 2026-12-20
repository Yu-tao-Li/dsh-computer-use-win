// Unit and HTTP contract tests for Issue #104 Part 2 (per-conversation session-tools toggle).
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SESSION_TOOLS_ROUTE,
  LAST_CHAT_CHOICE_FILENAME,
  normalizeLastChatChoice,
  readChatChoiceState,
  writeChatChoiceState,
  readLastChatChoice,
  writeLastChatChoice,
  clearLastChatChoice,
  parseWincuCommandArgs,
  foldWincuSessionEvents,
  createSessionToolsProjectionUnit,
  filterAssemblyForSession,
  createSessionToolsHandler,
  effectiveSessionView,
  formatSessionToolsStatus,
  wincuUsageText,
  chatControlsDisabledText,
} from '../mcp/session-tools.mjs';
import { checkSessionToolAccess } from '../mcp/policy.mjs';
import { DESKTOP_ONLY_TOOLS, pruneToolSchemaForComponents } from '../mcp/catalog.mjs';
import { buildServerInstructions, normalizeSettings, enabledToolsForSettings, DEFAULT_SETTINGS } from '../mcp/settings.mjs';

const PFX = 'mcp__wincu__windows_computer_use_';
const DEFAULTS_CHAT = { chatDefault: DEFAULT_SETTINGS.chatDefault, chatDefaultSince: DEFAULT_SETTINGS.chatDefaultSince };

// 1. parseWincuCommandArgs
assert.equal(parseWincuCommandArgs(''), null);
assert.equal(parseWincuCommandArgs('   '), null);
assert.equal(parseWincuCommandArgs('unknown-arg'), null);
assert.equal(parseWincuCommandArgs('[]'), null);
assert.equal(parseWincuCommandArgs('{"other":true}'), null);
assert.deepEqual(parseWincuCommandArgs('off'), { computerUse: false, browser: false });
assert.deepEqual(parseWincuCommandArgs('ON'), { computerUse: true, browser: true });
assert.deepEqual(parseWincuCommandArgs('toggle', { computerUse: true, browser: false }), { computerUse: false, browser: false });
assert.deepEqual(parseWincuCommandArgs('toggle', { computerUse: false, browser: false }), { computerUse: true, browser: true });
assert.deepEqual(parseWincuCommandArgs('desktop off', { computerUse: true, browser: true }), { computerUse: false, browser: true });
assert.deepEqual(parseWincuCommandArgs('desktop toggle', { computerUse: true, browser: true }), { computerUse: false, browser: true });
assert.deepEqual(parseWincuCommandArgs('desktop toggle', { computerUse: false, browser: false }), { computerUse: true, browser: false });
assert.deepEqual(parseWincuCommandArgs('computer-use on', { computerUse: false, browser: false }), { computerUse: true, browser: false });
assert.deepEqual(parseWincuCommandArgs('browser off', { computerUse: true, browser: true }), { computerUse: true, browser: false });
assert.deepEqual(parseWincuCommandArgs('browser toggle', { computerUse: true, browser: true }), { computerUse: true, browser: false });
assert.deepEqual(parseWincuCommandArgs('browser toggle', { computerUse: false, browser: false }), { computerUse: false, browser: true });
assert.deepEqual(parseWincuCommandArgs('computerUse=false browser=true'), { computerUse: false, browser: true });
assert.deepEqual(parseWincuCommandArgs('{"computerUse":false,"browser":true}'), { computerUse: false, browser: true });
assert.deepEqual(parseWincuCommandArgs('{"browser":false}', { computerUse: true, browser: true }), { computerUse: true, browser: false });

// 2. foldWincuSessionEvents & createSessionToolsProjectionUnit
// Per-chat choices apply while the chat switch is on in settings (it is off by
// default; the paused case is checked further down).
const global = normalizeSettings({ computerUseEnabled: true, browserEnabled: true, showChatControls: true });
const unit = createSessionToolsProjectionUnit(() => global);
assert.equal(unit.key, 'wincu');
assert.equal(unit.stateVersion, 1);
const s0 = unit.init();
assert.deepEqual(s0, { computerUse: null, browser: null });
for (const computerUse of [null, true, false]) {
  for (const browser of [null, true, false]) {
    const overrides = { computerUse, browser };
    const saved = unit.stateSchema.parse(JSON.parse(JSON.stringify(overrides)));
    assert.deepEqual(saved, overrides);
    assert.deepEqual(unit.wire.viewSchema.parse(unit.wire.view(saved)), unit.view(overrides));
  }
}
for (const invalid of [null, [], {}, { computerUse: false }, { computerUse: 0, browser: null }]) {
  assert.throws(() => unit.stateSchema.parse(invalid), TypeError);
}
assert.equal(Object.is(unit.apply(s0, { type: 'user/message', data: {} }), s0), true);
assert.equal(Object.is(unit.apply(s0, { type: 'command/run', data: { name: 'plan', args: ' off' } }), s0), true);
assert.equal(Object.is(unit.apply(s0, { type: 'command/run', data: { name: 'wincu', args: '' } }), s0), true);
assert.equal(Object.is(unit.apply(s0, { type: 'command/run', data: { name: 'wincu', args: ' invalid' } }), s0), true);

const s1 = unit.apply(s0, { type: 'command/run', data: { name: 'wincu', args: ' off' } });
assert.deepEqual(s1, { computerUse: false, browser: false });
assert.equal(Object.is(unit.apply(s1, { type: 'command/run', data: { name: 'wincu', args: ' off' } }), s1), true, 'Idempotent transition preserves Object.is');
assert.deepEqual(unit.schema.parse(unit.view(s1)), {
  enabled: false, savedWincuDesktop: false, savedWincuBrowser: false, priorCuwinUsage: false,
  computerUse: false, browser: false, globalComputerUse: true, globalBrowser: true, overrideComputerUse: false, overrideBrowser: false, overrideControlEnabled: null,
  desktopEngine: 'wincu', effectiveDesktopEngine: 'none', overrideDesktopEngine: null, officialCuaAvailable: false, wincuDesktop: false, officialDesktop: false,
});

const s2 = unit.apply(s1, { type: 'command/run', data: { name: 'wincu', args: ' browser on' } });
assert.deepEqual(s2, { computerUse: false, browser: true });
assert.deepEqual(foldWincuSessionEvents([
  { type: 'command/run', data: { name: 'wincu', args: ' off' } },
  { type: 'command/run', data: { name: 'wincu', args: ' browser on' } },
], global), { computerUse: false, browser: true });
assert.deepEqual(foldWincuSessionEvents([
  { type: 'command/run', data: { commandId: 'c1', name: 'wincu', args: ' off' } },
  { type: 'command/run', data: { commandId: 'c2', name: 'wincu', args: ' toggle' } },
], global, { excludeCommandId: 'c2' }), { computerUse: false, browser: false });
assert.deepEqual(foldWincuSessionEvents([
  { type: 'command/run', data: { commandId: 'cmd-open', name: 'wincu', args: ' toggle' } },
  { type: 'command/run', data: { commandId: 'wcu-http-1', name: 'wincu', args: ' {"computerUse":false,"browser":true}' } },
  { type: 'command/done', data: { commandId: 'wcu-http-1', kind: 'success' } },
], global, { excludeOpenSlashCommands: true }), { computerUse: false, browser: true });
assert.deepEqual(foldWincuSessionEvents([
  { type: 'command/run', data: { commandId: 'cmd-done', name: 'wincu', args: ' off' } },
  { type: 'command/done', data: { commandId: 'cmd-done', kind: 'success' } },
  { type: 'command/run', data: { commandId: 'cmd-open', name: 'wincu', args: ' toggle' } },
], global, { excludeOpenSlashCommands: true }), { computerUse: false, browser: false });

// Global ceiling caps view, and partial toggle under global (F, T) preserves null inheritance
const globalCUOff = normalizeSettings({ computerUseEnabled: false, browserEnabled: true, showChatControls: true });
const unitCUOff = createSessionToolsProjectionUnit(() => globalCUOff);
assert.deepEqual(unitCUOff.view({ computerUse: true, browser: true }), {
  computerUse: false,
  browser: true,
  globalComputerUse: false,
  globalBrowser: true,
  enabled: true, savedWincuDesktop: true, savedWincuBrowser: true, priorCuwinUsage: false,
  overrideComputerUse: true,
  overrideBrowser: true,
  overrideControlEnabled: null,
  desktopEngine: 'wincu',
  effectiveDesktopEngine: 'none',
  overrideDesktopEngine: null,
  officialCuaAvailable: false,
  wincuDesktop: false,
  officialDesktop: false,
});
assert.deepEqual(parseWincuCommandArgs('browser off', { computerUse: null, browser: null }, globalCUOff), {
  computerUse: null,
  browser: false,
});
assert.deepEqual(parseWincuCommandArgs('toggle', { computerUse: null, browser: false }, globalCUOff), {
  computerUse: true,
  browser: true,
});
assert.deepEqual(foldWincuSessionEvents([
  { type: 'command/run', data: { name: 'wincu', args: ' browser off' } },
], globalCUOff), { computerUse: null, browser: false });
let activeGlobalForUnit = globalCUOff;
const unitPartialInherit = createSessionToolsProjectionUnit(() => activeGlobalForUnit);
const partialState = unitPartialInherit.apply(unitPartialInherit.init(), {
  type: 'command/run',
  data: { name: 'wincu', args: ' browser off' },
});
assert.deepEqual(partialState, { computerUse: null, browser: false });
assert.deepEqual(unitPartialInherit.view(partialState), {
  computerUse: false,
  browser: false,
  globalComputerUse: false,
  globalBrowser: true,
  enabled: true, savedWincuDesktop: true, savedWincuBrowser: false, priorCuwinUsage: false,
  overrideComputerUse: null,
  overrideBrowser: false,
  overrideControlEnabled: null,
  desktopEngine: 'wincu',
  effectiveDesktopEngine: 'none',
  overrideDesktopEngine: null,
  officialCuaAvailable: false,
  wincuDesktop: false,
  officialDesktop: false,
});
activeGlobalForUnit = global;
assert.deepEqual(unitPartialInherit.view(partialState), {
  computerUse: true,
  browser: false,
  globalComputerUse: true,
  globalBrowser: true,
  enabled: true, savedWincuDesktop: true, savedWincuBrowser: false, priorCuwinUsage: false,
  overrideComputerUse: null,
  overrideBrowser: false,
  overrideControlEnabled: null,
  desktopEngine: 'wincu',
  effectiveDesktopEngine: 'wincu',
  overrideDesktopEngine: null,
  officialCuaAvailable: false,
  wincuDesktop: true,
  officialDesktop: false,
});

// Per-chat choices apply only while the chat switch is on in settings. Off,
// every conversation follows the settings; the choices stay recorded and
// apply again when the switch comes back. Settings without the field keep
// the choices active (older callers).
const chatOff = normalizeSettings({ computerUseEnabled: true, browserEnabled: true, showChatControls: false });
const chatOn = normalizeSettings({ computerUseEnabled: true, browserEnabled: true, showChatControls: true });
assert.deepEqual(effectiveSessionView({ computerUse: false, browser: false }, chatOff), {
  computerUse: true, browser: true, globalComputerUse: true, globalBrowser: true,
  enabled: true, savedWincuDesktop: false, savedWincuBrowser: false,
  overrideComputerUse: false, overrideBrowser: false, overrideControlEnabled: null, defaultComputerUse: true, defaultBrowser: true,
  desktopEngine: 'wincu', effectiveDesktopEngine: 'wincu', globalDesktopEngine: 'wincu',
  overrideDesktopEngine: null, defaultDesktopEngine: 'wincu', wincuDesktop: true, officialDesktop: false, officialCuaAvailable: false,
  paused: true,
});
assert.deepEqual(effectiveSessionView({ computerUse: false, browser: null }, chatOn), {
  computerUse: false, browser: true, globalComputerUse: true, globalBrowser: true,
  enabled: true, savedWincuDesktop: false, savedWincuBrowser: true,
  overrideComputerUse: false, overrideBrowser: null, overrideControlEnabled: null, defaultComputerUse: true, defaultBrowser: true,
  desktopEngine: 'wincu', effectiveDesktopEngine: 'none', globalDesktopEngine: 'wincu',
  overrideDesktopEngine: null, defaultDesktopEngine: 'wincu', wincuDesktop: false, officialDesktop: false, officialCuaAvailable: false,
  paused: false,
});
// #116: new chats can start off. A chat's own choice still wins, the
// adapter's per-chat fallback (older chat, subagent) wins over the setting,
// and with the chat switch hidden every chat follows the settings.
const startsOff = normalizeSettings({ computerUseEnabled: true, browserEnabled: true, showChatControls: true, chatDefault: 'off' });
assert.deepEqual(DEFAULTS_CHAT, { chatDefault: 'on', chatDefaultSince: 0 });
assert.deepEqual(effectiveSessionView(null, startsOff), {
  computerUse: false, browser: false, globalComputerUse: true, globalBrowser: true,
  enabled: false, savedWincuDesktop: false, savedWincuBrowser: false,
  overrideComputerUse: null, overrideBrowser: null, overrideControlEnabled: null, defaultComputerUse: false, defaultBrowser: false,
  desktopEngine: 'wincu', effectiveDesktopEngine: 'none', globalDesktopEngine: 'wincu',
  overrideDesktopEngine: null, defaultDesktopEngine: 'wincu', wincuDesktop: false, officialDesktop: false, officialCuaAvailable: false,
  paused: false,
});
assert.deepEqual([effectiveSessionView({ computerUse: true, browser: null }, startsOff).computerUse, effectiveSessionView({ computerUse: true, browser: null }, startsOff).browser], [true, false], 'Own choice first, then the default');
assert.deepEqual([effectiveSessionView(null, startsOff, { computerUse: true, browser: false }).computerUse, effectiveSessionView(null, startsOff, { computerUse: true, browser: false }).browser], [true, false], 'A per-chat fallback replaces the setting');
assert.equal(effectiveSessionView(null, { ...startsOff, showChatControls: false }).computerUse, true, 'Switch hidden: the default does not apply');
assert.equal(effectiveSessionView(null, { ...startsOff, computerUseEnabled: false }, { computerUse: true, browser: true }).computerUse, false, 'A fallback never lifts a setting');
assert.deepEqual(parseWincuCommandArgs('toggle', { computerUse: null, browser: null }, startsOff), { computerUse: true, browser: true }, 'toggle in a chat that started off turns it on');
assert.deepEqual(parseWincuCommandArgs('toggle', { computerUse: null, browser: null, defaultComputerUse: true, defaultBrowser: true }, startsOff), { computerUse: false, browser: false }, 'toggle uses the per-chat fallback');
assert.deepEqual(parseWincuCommandArgs('browser toggle', { computerUse: null, browser: null }, startsOff), { computerUse: null, browser: true });
assert.deepEqual(foldWincuSessionEvents([{ type: 'command/run', data: { name: 'wincu', args: 'toggle' } }], startsOff, { fallback: { computerUse: true, browser: true } }), { computerUse: false, browser: false });
const unitStartsOff = createSessionToolsProjectionUnit(() => startsOff);
const earlyToggle = { type: 'command/run', time: 100, data: { name: 'wincu', args: ' browser toggle' } };
for (const since of [0, 200]) {
  const changedDefault = { ...startsOff, chatDefaultSince: since };
  const unit = createSessionToolsProjectionUnit(() => changedDefault);
  const expected = { computerUse: null, browser: false };
  assert.deepEqual(unit.apply(unit.init(), earlyToggle), expected, 'old commands keep their original on default');
  assert.deepEqual(foldWincuSessionEvents([earlyToggle], changedDefault), expected);
}
assert.deepEqual([unitStartsOff.view(unitStartsOff.init()).computerUse, unitStartsOff.view(unitStartsOff.init()).overrideComputerUse], [false, null], 'The projection view shows the settings default and the missing choice');
assert.equal(effectiveSessionView({ computerUse: false, browser: false }, { computerUseEnabled: true, browserEnabled: true }).computerUse, false, 'No field: choices stay active');
assert.equal(effectiveSessionView({ computerUse: true, browser: true }, normalizeSettings({ computerUseEnabled: false, browserEnabled: true, showChatControls: false })).computerUse, false, 'Paused choices never lift a setting');
let unitGlobal = chatOff;
const unitPaused = createSessionToolsProjectionUnit(() => unitGlobal);
const offState = unitPaused.apply(unitPaused.init(), { type: 'command/run', data: { name: 'wincu', args: ' off' } });
assert.deepEqual(offState, { computerUse: false, browser: false }, 'The choice is recorded while paused');
assert.deepEqual([unitPaused.view(offState).computerUse, unitPaused.view(offState).browser], [true, true], 'Paused: the conversation follows the settings');
unitGlobal = chatOn;
assert.deepEqual([unitPaused.view(offState).computerUse, unitPaused.view(offState).browser], [false, false], 'Back on: the recorded choice applies again');

// The command row reads in DSH's language; English stays the fallback.
assert.equal(formatSessionToolsStatus({ computerUse: false, browser: true }, chatOn), 'Session capabilities — Desktop control: OFF, Browser control: ON.');
assert.equal(formatSessionToolsStatus({ computerUse: false, browser: true }, globalCUOff, 'en-US'), 'Session capabilities — Desktop control: OFF (disabled globally), Browser control: ON.');
assert.equal(formatSessionToolsStatus({ computerUse: false, browser: true }, chatOn, 'zh-CN'), '本对话：桌面操控 关 · 浏览器操控 开');
assert.equal(formatSessionToolsStatus({ computerUse: false, browser: true }, globalCUOff, 'zh'), '本对话：桌面操控 关（设置中已关闭） · 浏览器操控 开');
assert.equal(formatSessionToolsStatus({ computerUse: true, browser: true }, chatOff, 'zh'), '本对话：桌面操控 开 · 浏览器操控 开。本对话沿用全局设置');
assert.equal(formatSessionToolsStatus({ computerUse: true, browser: true }, chatOff, 'en-US'), 'Session capabilities — Desktop control: ON, Browser control: ON. This chat uses the global settings.');
assert.match(formatSessionToolsStatus({ computerUse: true, browser: true }, chatOff, 'zh'), /本对话沿用全局设置$/);
assert.match(formatSessionToolsStatus({ computerUse: true, browser: true }, chatOff, 'en-US'), /This chat uses the global settings\.$/);
assert.match(chatControlsDisabledText('en-US'), /^This chat uses the global settings\./);
assert.match(chatControlsDisabledText('en-US'), /"New chat"/);
assert.match(chatControlsDisabledText('zh-CN'), /^本对话沿用全局设置/);
assert.match(chatControlsDisabledText('zh-CN'), /新对话默认/);
assert.equal(wincuUsageText('ru'), 'Usage: /wincu [on|off|toggle|desktop on|off|wincu|official|browser on|off|engine wincu|official]');
assert.match(wincuUsageText('zh-Hans'), /^用法：\/wincu/);

// Dual-read regression guarantee: client parseWincuStatus must read BOTH legacy protocol rows and new canonical rows cleanly.
{
  const clientSrc = readFileSync(new URL('../client/src/main.js', import.meta.url), 'utf8');
  const fnMatch = /function parseWincuStatus\(text\)\{[\s\S]*?\n    \}/.exec(clientSrc);
  assert.ok(fnMatch, 'client/src/main.js must define parseWincuStatus');
  const parseWincuStatus = new Function(`${fnMatch[0]}\nreturn parseWincuStatus;`)();

  const legacyCases = [
    ['Session capabilities — Desktop Computer Use: OFF, Browser Use: ON.', { desktop: 'commandOff', browser: 'commandOn', paused: false }],
    ['Session capabilities — Desktop Computer Use: OFF (disabled globally), Browser Use: ON.', { desktop: 'commandOffGlobal', browser: 'commandOn', paused: false }],
    ['Session capabilities — Desktop Computer Use: ON (CUWin Plugin), Browser Use: ON.', { desktop: 'commandOnWincu', browser: 'commandOn', paused: false }],
    ['Session capabilities — Desktop Computer Use: ON (DSH Official), Browser Use: OFF.', { desktop: 'commandOnOfficial', browser: 'commandOff', paused: false }],
    ['Session capabilities — Desktop Computer Use: ON, Browser Use: ON. Per-chat switches are off in settings, so this chat follows the settings.', { desktop: 'commandOn', browser: 'commandOn', paused: true }],
    ['本对话：桌面操控 关 · 浏览器操控 开。设置里没打开“对话开关”，本对话按设置执行', { desktop: 'commandOff', browser: 'commandOn', paused: true }],
    ['本对话：桌面操控 开 · 浏览器操控 关。设置中未开启在对话里单独开关，本对话按设置执行', { desktop: 'commandOn', browser: 'commandOff', paused: true }],
  ];
  for (const [input, expected] of legacyCases) {
    assert.deepEqual(parseWincuStatus(input), expected, `Legacy protocol row must still parse: ${input}`);
  }

  const canonicalCases = [
    [formatSessionToolsStatus({ computerUse: false, browser: true }, chatOn, 'en-US'), { desktop: 'commandOff', browser: 'commandOn', paused: false }],
    [formatSessionToolsStatus({ computerUse: false, browser: true }, globalCUOff, 'en-US'), { desktop: 'commandOffGlobal', browser: 'commandOn', paused: false }],
    [formatSessionToolsStatus({ computerUse: true, browser: true, officialCuaAvailable: true, effectiveDesktopEngine: 'wincu' }, chatOn, 'en-US'), { desktop: 'commandOnWincu', browser: 'commandOn', paused: false }],
    [formatSessionToolsStatus({ computerUse: true, browser: false, officialCuaAvailable: true, effectiveDesktopEngine: 'official' }, chatOn, 'en-US'), { desktop: 'commandOnOfficial', browser: 'commandOff', paused: false }],
    [formatSessionToolsStatus({ computerUse: true, browser: true }, chatOff, 'en-US'), { desktop: 'commandOn', browser: 'commandOn', paused: true }],
    [formatSessionToolsStatus({ computerUse: false, browser: true }, chatOn, 'zh-CN'), { desktop: 'commandOff', browser: 'commandOn', paused: false }],
    [formatSessionToolsStatus({ computerUse: false, browser: true }, globalCUOff, 'zh-CN'), { desktop: 'commandOffGlobal', browser: 'commandOn', paused: false }],
    [formatSessionToolsStatus({ computerUse: true, browser: true, officialCuaAvailable: true, effectiveDesktopEngine: 'wincu' }, chatOn, 'zh-CN'), { desktop: 'commandOnWincu', browser: 'commandOn', paused: false }],
    [formatSessionToolsStatus({ computerUse: true, browser: false, officialCuaAvailable: true, effectiveDesktopEngine: 'official' }, chatOn, 'zh-CN'), { desktop: 'commandOnOfficial', browser: 'commandOff', paused: false }],
    [formatSessionToolsStatus({ computerUse: true, browser: true }, chatOff, 'zh-CN'), { desktop: 'commandOn', browser: 'commandOn', paused: true }],
  ];
  for (const [input, expected] of canonicalCases) {
    assert.deepEqual(parseWincuStatus(input), expected, `Canonical status row must round-trip through parseWincuStatus: ${input}`);
  }

  // Session folding ignores legacy vs canonical command/done text and replays identically
  assert.deepEqual(
    foldWincuSessionEvents([
      { type: 'command/run', data: { commandId: 'old-1', name: 'wincu', args: ' off' } },
      { type: 'command/done', data: { commandId: 'old-1', kind: 'success', text: legacyCases[4][0] } },
      { type: 'command/run', data: { commandId: 'new-2', name: 'wincu', args: ' browser on' } },
      { type: 'command/done', data: { commandId: 'new-2', kind: 'success', text: canonicalCases[0][0] } },
    ], chatOn),
    { computerUse: false, browser: true },
  );
}

// 2b. Desktop engine coexistence & built-in CUA stripping (DSH 0.3.0-rc.3)
assert.deepEqual(parseWincuCommandArgs('desktop official', { computerUse: null, browser: null }), { computerUse: true, browser: null, desktopEngine: 'official' });
assert.deepEqual(parseWincuCommandArgs('desktop off', { computerUse: true, browser: true, desktopEngine: 'official' }), { computerUse: false, browser: true, desktopEngine: 'official' }, 'Turning desktop off preserves remembered desktopEngine');
assert.deepEqual(parseWincuCommandArgs('off', { computerUse: true, browser: true, desktopEngine: 'official' }), { computerUse: false, browser: false, desktopEngine: 'official' });
assert.deepEqual(parseWincuCommandArgs('engine wincu', { computerUse: false, browser: true, desktopEngine: 'official' }), { computerUse: false, browser: true, desktopEngine: 'wincu' });
assert.deepEqual(parseWincuCommandArgs('official', { computerUse: null, browser: false }), { computerUse: true, browser: false, desktopEngine: 'official' });
// Projected and persisted choices must agree after reopening the chat.
for (const [desk, web] of [[false, true], [true, false], [true, true]]) {
  const unit = createSessionToolsProjectionUnit(() => chatOn, { isOfficialCuaAvailable: () => true, getPriorCuwinUsage: () => true });
  const events = [];
  let state = unit.init();
  const step = (patch, expected) => {
    const args = typeof patch === 'string' ? patch : JSON.stringify(patch);
    const commandId = `wcu-http-${events.length + 1}`;
    const ev = { type: 'command/run', data: { commandId, name: 'wincu', args } };
    const done = { type: 'command/done', data: { commandId, kind: 'success' } };
    events.push(ev, done);
    state = unit.stateSchema.parse(JSON.parse(JSON.stringify(unit.apply(unit.apply(state, ev), done))));
    assert.deepEqual(state, foldWincuSessionEvents(events, chatOn));
    const v = unit.wire.viewSchema.parse(unit.view(state));
    assert.deepEqual([v.enabled, v.wincuDesktop, v.browser, v.officialDesktop], expected);
    assert.deepEqual([v.savedWincuDesktop, v.savedWincuBrowser, v.priorCuwinUsage], [desk, web, true]);
  };
  const off = [false, false, false, false];
  const plugin = [true, desk, web, false];
  const official = [true, false, false, true];
  step({ computerUse: desk, browser: web, controlEnabled: true }, plugin);
  step({ desktopEngine: 'official', controlEnabled: true }, official);
  const missing = effectiveSessionView(state, chatOn);
  assert.deepEqual([missing.computerUse, missing.browser, missing.effectiveDesktopEngine], [false, false, 'none']);
  step({ controlEnabled: false }, off);
  step({ controlEnabled: true }, official);
  step({ desktopEngine: 'wincu' }, plugin);
  step('off', off);
  step('on', plugin);
  if (desk !== web) {
    step(desk ? 'desktop off' : 'browser off', off);
    step('toggle', plugin);
  }
  assert.throws(() => unit.stateSchema.parse({ ...state, controlEnabled: 'true' }));
}
assert.equal(effectiveSessionView(null, chatOn, { controlEnabled: false, computerUse: true, browser: true }).browser, false);
const officialViewOn = effectiveSessionView({ computerUse: true, browser: true, desktopEngine: 'official' }, chatOn, undefined, { officialCuaAvailable: true });
assert.equal(officialViewOn.effectiveDesktopEngine, 'official');
assert.equal(officialViewOn.officialDesktop, true);
assert.equal(officialViewOn.wincuDesktop, false);
assert.equal(officialViewOn.browser, false);
assert.equal(officialViewOn.overrideBrowser, true, 'Official keeps the saved preference but blocks WinCU web');
assert.equal(formatSessionToolsStatus(officialViewOn, chatOn, 'zh-CN'), '本对话：桌面操控 开（DSH 官方） · 浏览器操控 关');
assert.equal(formatSessionToolsStatus(officialViewOn, chatOn, 'en-US'), 'Session capabilities — Desktop control: ON (DSH Official), Browser control: OFF.');
const wincuDualViewOn = effectiveSessionView({ computerUse: true, browser: true, desktopEngine: 'wincu' }, chatOn, undefined, { officialCuaAvailable: true });
assert.equal(formatSessionToolsStatus(wincuDualViewOn, chatOn, 'zh-CN'), '本对话：桌面操控 开（CUWin 插件） · 浏览器操控 开');
assert.equal(formatSessionToolsStatus(wincuDualViewOn, chatOn, 'en-US'), 'Session capabilities — Desktop control: ON (CUWin Plugin), Browser control: ON.');
const officialViewFallback = effectiveSessionView({ computerUse: true, browser: true, desktopEngine: 'official' }, chatOn, undefined, { officialCuaAvailable: false });
assert.equal(officialViewFallback.effectiveDesktopEngine, 'none', 'Losing CUA must never activate WinCU');
assert.equal(officialViewFallback.browser, false);
const engineProjection = createSessionToolsProjectionUnit(() => chatOn, { isOfficialCuaAvailable: () => true });
const switchEngine = (s, args) => engineProjection.apply(s, { type: 'command/run', data: { name: 'wincu', args } });
for (const browser of [false, true]) {
  const raw = { computerUse: true, browser };
  const selected = switchEngine(raw, 'engine official');
  const view = engineProjection.schema.parse(engineProjection.view(selected));
  assert.equal(view.officialDesktop, true);
  assert.equal(view.browser, false);
  assert.equal(view.overrideBrowser, browser);
  assert.deepEqual(switchEngine(selected, 'engine wincu'), { ...raw, desktopEngine: 'wincu' });
}
assert.equal(effectiveSessionView(null, chatOn, officialViewOn, { officialCuaAvailable: true }).browser, false);
assert.equal(effectiveSessionView(null, { ...chatOn, desktopEngine: 'official' }, undefined, { officialCuaAvailable: true }).browser, false);
const pausedGlobalOffOfficial = effectiveSessionView(null, normalizeSettings({ computerUseEnabled: false, browserEnabled: true, showChatControls: false }), undefined, { officialCuaAvailable: true });
assert.equal(pausedGlobalOffOfficial.officialDesktop, true, 'Disabling WinCU desktop with hidden chat switch must not interfere with built-in CUA');

const dualAssembly = {
  tools: [
    { name: 'shell', parameters: { type: 'object', properties: {} } },
    { name: 'cua_run_code', parameters: { type: 'object', properties: { code: { type: 'string' } } } },
    { name: 'cua', parameters: { type: 'object', properties: {} } },
    { name: `${PFX}launch_app`, parameters: { type: 'object', properties: { target: { type: 'string' } } } },
    { name: `${PFX}click`, parameters: { type: 'object', properties: { browserTab: { type: 'string' }, nativeWindowHandle: { type: 'integer' } } } },
  ],
  sections: [
    { name: 'computer-use:dsh-cua', text: 'A'.repeat(16500) },
    { name: 'mcp:wincu', text: buildServerInstructions(global, enabledToolsForSettings(global)) },
  ],
};
const wincuEngineAsm = filterAssemblyForSession(dualAssembly, {
  sessionState: effectiveSessionView({ computerUse: true, browser: true, desktopEngine: 'wincu' }, chatOn, undefined, { officialCuaAvailable: true }),
  globalSettings: global,
});
assert.equal(wincuEngineAsm.tools.some(t => t.name === 'cua_run_code' || t.name === 'cua'), false, 'WinCU engine strips built-in CUA tools');
assert.equal(wincuEngineAsm.sections.some(s => s.name === 'computer-use:dsh-cua'), false, 'WinCU engine strips 16.5 KB computer-use:dsh-cua prompt');
assert.match(wincuEngineAsm.sections.find(s => s.name === 'mcp:wincu').text, /without loading the built-in computer-use skill/i);
assert.match(wincuEngineAsm.sections.find(s => s.name === 'mcp:wincu').text, /maxDepth<=12/);

for (const state of [officialViewOn, { ...officialViewOn, browser: true, wincuDesktop: true }]) {
  const view = filterAssemblyForSession(dualAssembly, { sessionState: state, globalSettings: global });
  assert.deepEqual(view.tools.map(t => t.name), ['shell', 'cua_run_code', 'cua']);
  assert.deepEqual(view.sections.map(s => s.name), ['computer-use:dsh-cua']);
}

const officialOnlyAsm = filterAssemblyForSession(dualAssembly, {
  sessionState: effectiveSessionView({ computerUse: true, browser: false, desktopEngine: 'official' }, chatOn, undefined, { officialCuaAvailable: true }),
  globalSettings: global,
});
assert.equal(officialOnlyAsm.tools.some(t => t.name === 'cua_run_code'), true);
assert.equal(officialOnlyAsm.tools.some(t => t.name.startsWith(PFX)), false);
assert.equal(officialOnlyAsm.sections.some(s => s.name === 'mcp:wincu'), false);

const bothOffAsm = filterAssemblyForSession(dualAssembly, {
  sessionState: effectiveSessionView({ computerUse: false, browser: false, desktopEngine: 'official' }, chatOn, undefined, { officialCuaAvailable: true }),
  globalSettings: global,
});
assert.equal(bothOffAsm.tools.some(t => t.name === 'cua_run_code' || t.name.startsWith(PFX)), false);
assert.equal(bothOffAsm.sections.length, 0);

// 3. filterAssemblyForSession across (T,T), (F,F), (F,T), (T,F)
const globalInstructions = buildServerInstructions(global, enabledToolsForSettings(global));
const sampleAssembly = {
  tools: [
    { name: 'shell', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
    { name: `${PFX}launch_app`, parameters: { type: 'object', properties: { target: { type: 'string' }, activate: { type: 'boolean' } } } },
    { name: `${PFX}ocr`, parameters: { type: 'object', properties: { query: { type: 'string' } } } },
    { name: `${PFX}move_window`, parameters: { type: 'object', properties: { x: { type: 'integer' } } } },
    { name: `${PFX}set_value`, parameters: { type: 'object', properties: { elementId: { type: 'string' }, value: { type: 'string' }, browserTab: { type: 'string' }, nativeWindowHandle: { type: 'integer' }, fallbackType: { type: 'boolean' } } } },
    { name: `${PFX}wait_for`, parameters: { type: 'object', properties: { condition: { type: 'string', enum: ['window', 'element', 'text'], default: 'window' }, scope: { type: 'string' }, browserTab: { type: 'string' } } } },
    { name: `${PFX}tools`, parameters: { type: 'object', properties: { operation: { type: 'string' } } } },
  ],
  sections: [
    { name: 'core:system', text: 'Core instructions' },
    { name: 'mcp:wincu', text: globalInstructions },
  ],
  contexts: [],
  variables: {},
};

const unchanged = filterAssemblyForSession(sampleAssembly, { sessionState: { computerUse: true, browser: true }, globalSettings: global });
assert.equal(unchanged, sampleAssembly);

const ff = filterAssemblyForSession(sampleAssembly, { sessionState: { computerUse: false, browser: false }, globalSettings: global });
assert.deepEqual(ff.tools.map(t => t.name), ['shell']);
assert.deepEqual(ff.sections.map(s => s.name), ['core:system']);

const ft = filterAssemblyForSession(sampleAssembly, { sessionState: { computerUse: false, browser: true }, globalSettings: global });
assert.deepEqual(ft.tools.map(t => t.name), ['shell', `${PFX}set_value`, `${PFX}wait_for`, `${PFX}tools`]);
const ftSetVal = ft.tools.find(t => t.name === `${PFX}set_value`);
assert.ok(ftSetVal.parameters.properties.browserTab);
assert.equal(ftSetVal.parameters.properties.nativeWindowHandle, undefined);
assert.equal(ftSetVal.parameters.properties.fallbackType, undefined);
const ftWaitFor = ft.tools.find(t => t.name === `${PFX}wait_for`);
assert.deepEqual(ftWaitFor.parameters.properties.condition.enum, ['element', 'text']);
assert.equal(ftWaitFor.parameters.properties.scope, undefined);
const ftSection = ft.sections.find(s => s.name === 'mcp:wincu').text;
assert.match(ftSection, /Browser-only policy/i);
assert.doesNotMatch(ftSection, /Excel:|Computer Use is the fallback/i);

const tf = filterAssemblyForSession(sampleAssembly, { sessionState: { computerUse: true, browser: false }, globalSettings: global });
assert.equal(tf.tools.length, sampleAssembly.tools.length);
assert.equal(tf.tools.find(t => t.name === `${PFX}set_value`).parameters.properties.browserTab, undefined);
const tfSection = tf.sections.find(s => s.name === 'mcp:wincu').text;
assert.doesNotMatch(tfSection, /Browser-first policy|browserTab/i);
assert.match(tfSection, /Excel:/);

// Parity/custom mcp:wincu text preserved when at least one component is ON
const parityAssembly = {
  ...sampleAssembly,
  sections: [{ name: 'mcp:wincu', text: 'Windows Computer Use MCP instructions parity section.' }],
};
assert.equal(
  filterAssemblyForSession(parityAssembly, { sessionState: { computerUse: false, browser: true }, globalSettings: global }).sections[0].text,
  'Windows Computer Use MCP instructions parity section.',
);
assert.equal(
  filterAssemblyForSession(parityAssembly, { sessionState: { computerUse: false, browser: false }, globalSettings: global }).sections.length,
  0,
);

// sdkSectionText replacement refreshes tools:sdk across (F,F), (F,T), and (T,T)
const sdkSampleAssembly = {
  ...sampleAssembly,
  sections: [
    ...sampleAssembly.sections,
    { name: 'tools:sdk', text: 'stale sdk with launch_app and other_tool' },
  ],
};
for (const desktop of [false, true]) {
  for (const kind of ['recipe', 'experience/recipe']) {
    const desc = 'steps/testCase/' + kind + ' on browserTab/nativeWindowHandle (step.arguments)';
    const target = desktop ? 'nativeWindowHandle' : 'browserTab';
    const unrelated = 'other: browserTab/nativeWindowHandle';
    const result = filterAssemblyForSession({
      tools: [{ name: PFX + 'batch', description: desc, parameters: { type: 'object', properties: {} } }],
      sections: [{ name: 'tools:sdk', text: desc + '\n' + unrelated }],
    }, { sessionState: { computerUse: desktop, browser: !desktop }, globalSettings: chatOn });
    const expected = desc.replace('browserTab/nativeWindowHandle', target);
    assert.equal(result.tools[0].description, expected);
    assert.equal(result.sections[0].text, expected + '\n' + unrelated);
  }
}
const sdkUpdatedFF = filterAssemblyForSession(sdkSampleAssembly, {
  sessionState: { computerUse: false, browser: false },
  globalSettings: global,
  sdkSectionText: 'fresh sdk with other_tool only',
});
assert.deepEqual(sdkUpdatedFF.sections.map(s => s.name), ['core:system', 'tools:sdk']);
assert.equal(sdkUpdatedFF.sections.find(s => s.name === 'tools:sdk').text, 'fresh sdk with other_tool only');
const sdkUpdatedTT = filterAssemblyForSession(sdkSampleAssembly, {
  sessionState: { computerUse: true, browser: true },
  globalSettings: global,
  sdkSectionText: 'restored sdk with all tools',
});
assert.equal(sdkUpdatedTT.sections.find(s => s.name === 'tools:sdk').text, 'restored sdk with all tools');

// 4. checkSessionToolAccess
assert.equal(checkSessionToolAccess('shell', {}, { computerUse: false, browser: false }), null);
assert.match(checkSessionToolAccess(`${PFX}wait`, {}, { computerUse: false, browser: false }), /^WCU_DISABLED_IN_SESSION/);
assert.match(checkSessionToolAccess(`${PFX}tools`, {}, { computerUse: false, browser: false }), /^WCU_DISABLED_IN_SESSION/);
for (const desktopTool of DESKTOP_ONLY_TOOLS) {
  assert.match(checkSessionToolAccess(`${PFX}${desktopTool}`, {}, { computerUse: false, browser: true }), /^WCU_DISABLED_IN_SESSION/);
}
// A remembered web preference must not dispatch any plugin calls while CUA is active.
{
  const official = effectiveSessionView({ desktopEngine: 'official', computerUse: true, browser: true },
    { showChatControls: true }, undefined, { officialCuaAvailable: true });
  assert.equal(official.computerUse, true);
  assert.equal(official.wincuDesktop, false);
  assert.match(checkSessionToolAccess(PFX + 'click', { x: 10, y: 5 }, official), /^WCU_DISABLED_IN_SESSION/);
  assert.match(checkSessionToolAccess(PFX + 'batch', { nativeWindowHandle: 42, steps: [{ action: 'click', arguments: { x: 10, y: 5 } }] }, official), /^WCU_DISABLED_IN_SESSION/);
  assert.match(checkSessionToolAccess(PFX + 'click', { browserTab: 't1', elementId: 't1:5' }, official), /^WCU_DISABLED_IN_SESSION/);
  assert.match(checkSessionToolAccess(PFX + 'wait', {}, { ...official, browser: false }), /^WCU_DISABLED_IN_SESSION/);
}
assert.match(checkSessionToolAccess(`${PFX}click`, { x: 10, y: 10 }, { computerUse: false, browser: true }), /^WCU_DISABLED_IN_SESSION/);
assert.equal(checkSessionToolAccess(`${PFX}click`, { elementId: 't1:5' }, { computerUse: false, browser: true }), null);
assert.equal(checkSessionToolAccess(`${PFX}wait`, { milliseconds: 1 }, { computerUse: false, browser: true }), null);
assert.equal(checkSessionToolAccess(`${PFX}tools`, { operation: 'enable', names: ['*'] }, { computerUse: false, browser: true }), null);
assert.match(checkSessionToolAccess(`${PFX}tools`, { operation: 'enable', names: ['*'] }, { computerUse: false, browser: false }), /^WCU_DISABLED_IN_SESSION/);
assert.match(checkSessionToolAccess(`${PFX}tools`, { operation: 'enable', names: ['launch_app'] }, { computerUse: false, browser: true }), /^WCU_DISABLED_IN_SESSION/);
assert.equal(checkSessionToolAccess(`${PFX}tools`, { operation: 'enable', names: ['click'] }, { computerUse: false, browser: true }), null);
assert.match(checkSessionToolAccess(`${PFX}batch`, { steps: [{ action: 'click', arguments: { x: 1, y: 1 } }] }, { computerUse: false, browser: true }), /^WCU_DISABLED_IN_SESSION/);
assert.equal(checkSessionToolAccess(`${PFX}batch`, { browserTab: 't1', steps: [{ action: 'click', arguments: { elementId: 't1:1' } }] }, { computerUse: false, browser: true }), null);
assert.match(checkSessionToolAccess(`${PFX}set_value`, { elementId: 'new-tab', value: 'https://example.com' }, { computerUse: true, browser: false }), /^WCU_DISABLED_IN_SESSION/);
assert.match(checkSessionToolAccess(`${PFX}snapshot`, { browserTab: 't1' }, { computerUse: true, browser: false }), /^WCU_DISABLED_IN_SESSION/);
assert.match(checkSessionToolAccess(`${PFX}batch`, { steps: [{ action: 'snapshot', arguments: { browserTab: 't1' } }] }, { computerUse: true, browser: false }), /^WCU_DISABLED_IN_SESSION/);
assert.equal(checkSessionToolAccess(`${PFX}click`, { x: 10, y: 10 }, { computerUse: true, browser: false }), null);

// 5. pruneToolSchemaForComponents keeps required intact
const pruned = pruneToolSchemaForComponents({ type: 'object', required: ['elementId', 'value'], properties: { elementId: { type: 'string' }, value: { type: 'string' }, browserTab: { type: 'string' }, fallbackType: { type: 'boolean' } } }, 'set_value', { computerUseEnabled: false, browserEnabled: true });
assert.deepEqual(pruned.required, ['elementId', 'value']);
assert.equal(pruned.properties.fallbackType, undefined);
assert.ok(pruned.properties.browserTab);

// 6. HTTP handler contract over real loopback HTTP server (including repeated POSTs & error draining)
const stateMap = new Map();
const handler = createSessionToolsHandler({
  getSessionTools: id => stateMap.get(id) ?? { computerUse: true, browser: true },
  setSessionTools: (id, patch) => {
    const prev = stateMap.get(id) ?? { computerUse: true, browser: true };
    const next = {
      computerUse: patch.computerUse ?? prev.computerUse,
      browser: patch.browser ?? prev.browser,
    };
    stateMap.set(id, next);
    return next;
  },
  getGlobalDefaults: () => ({ computerUseEnabled: true, browserEnabled: true }),
});
const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === SESSION_TOOLS_ROUTE) return void handler(req, res);
  res.writeHead(404);
  res.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}${SESSION_TOOLS_ROUTE}`;
try {
  // 403 without x-wcu-request or with cross-site
  const r403a = await fetch(baseUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 's1', computerUse: false }) });
  assert.equal(r403a.status, 403);
  const r403b = await fetch(baseUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-wcu-request': '1', 'sec-fetch-site': 'cross-site' }, body: JSON.stringify({ sessionId: 's1', computerUse: false }) });
  assert.equal(r403b.status, 403);

  // 405 DELETE
  const r405 = await fetch(baseUrl, { method: 'DELETE', headers: { 'x-wcu-request': '1' } });
  assert.equal(r405.status, 405);
  assert.equal(r405.headers.get('allow'), 'GET, POST');

  // 400 malformed JSON, missing sessionId, non-boolean
  const r400a = await fetch(baseUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-wcu-request': '1' }, body: '{bad' });
  assert.equal(r400a.status, 400);
  const r400b = await fetch(baseUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-wcu-request': '1' }, body: JSON.stringify({ sessionId: '', computerUse: false }) });
  assert.equal(r400b.status, 400);
  const r400c = await fetch(baseUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-wcu-request': '1' }, body: JSON.stringify({ sessionId: 's1', computerUse: 'nope' }) });
  assert.equal(r400c.status, 400);

  for (const [controlEnabled, status] of [[false, 200], [true, 200], [null, 400], ['false', 400]]) {
    const res = await fetch(baseUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ sessionId: 'master', controlEnabled, priorCuwinUsage: true }) });
    assert.equal(res.status, status);
    if (status === 200) assert.equal((await res.json()).priorCuwinUsage, false);
  }

  // 413 >64 KiB payload
  const big = JSON.stringify({ sessionId: 's1', computerUse: false, pad: 'x'.repeat(70 * 1024) });
  const r413 = await fetch(baseUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-wcu-request': '1' }, body: big });
  assert.equal(r413.status, 413);

  // Rapid GET/POST round-trips (no ECONNRESET)
  for (let i = 0; i < 10; i++) {
    const flag = i % 2 === 0 ? false : true;
    const postRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ sessionId: 's-loop', computerUse: flag, browser: flag }),
    });
    assert.equal(postRes.status, 200);
    const postBody = await postRes.json();
    assert.equal(postBody.computerUse, flag);
    assert.equal(postBody.browser, flag);
    const getRes = await fetch(`${baseUrl}?sessionId=s-loop`, { headers: { 'x-wcu-request': '1' } });
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.computerUse, flag);
  }
} finally {
  server.close();
}

// 6. Explicit both-off CUWin -> Official -> CUWin round-trip parity (UI JSON payloads vs slash commands + reload/replay)
{
  const chatOnGlobal = { ...DEFAULT_SETTINGS, showChatControls: true, computerUseEnabled: true, browserEnabled: true };
  const chatOffGlobal = { ...chatOnGlobal, chatDefault: 'off', chatDefaultSince: 100 };
  const noDeskGlobal = { ...chatOnGlobal, computerUseEnabled: false, browserEnabled: true };
  const replay = (argsList, settings = chatOnGlobal, timeBase = 200) => {
    const events = argsList.map((args, idx) => ({
      type: 'command/run',
      time: timeBase + idx,
      data: { name: 'wincu', args, commandId: `cmd-${idx}` },
    }));
    const raw = foldWincuSessionEvents(events, settings);
    return { raw, view: effectiveSessionView(raw, settings, undefined, { officialCuaAvailable: true }) };
  };

  // UI sequence: browser-only -> turn off browser -> switch Official -> switch CUWin
  const uiRoundTrip = replay([
    '{"computerUse":false,"controlEnabled":true}',
    '{"browser":false,"controlEnabled":true}',
    '{"desktopEngine":"official","controlEnabled":true}',
    '{"desktopEngine":"wincu","controlEnabled":true}',
  ]);
  const cmdRoundTrip = replay([
    '{"computerUse":false,"controlEnabled":true}',
    '{"browser":false,"controlEnabled":true}',
    'engine official',
    'engine wincu',
  ]);
  for (const [label, res] of [['ui', uiRoundTrip], ['cmd', cmdRoundTrip]]) {
    assert.equal(res.view.enabled, true, `${label}: master stays on`);
    assert.equal(res.view.desktopEngine, 'wincu', `${label}: engine returned to wincu`);
    assert.equal(res.view.savedWincuDesktop, false, `${label}: desktop stays off`);
    assert.equal(res.view.savedWincuBrowser, false, `${label}: browser stays off`);
    assert.equal(res.view.wincuDesktop, false, `${label}: wincuDesktop stays false`);
    assert.equal(res.view.browser, false, `${label}: browser stays false`);
    assert.equal(res.view.officialDesktop, false, `${label}: officialDesktop stays false`);
  }

  // Global desktop disabled: explicit both-off -> Official -> CUWin still stays F/F (never auto-enables browser)
  const noDeskRoundTrip = replay([
    '{"computerUse":false,"controlEnabled":true}',
    '{"browser":false,"controlEnabled":true}',
    '{"desktopEngine":"official","controlEnabled":true}',
    '{"desktopEngine":"wincu","controlEnabled":true}',
  ], noDeskGlobal);
  assert.equal(noDeskRoundTrip.view.savedWincuDesktop, false);
  assert.equal(noDeskRoundTrip.view.savedWincuBrowser, false);
  assert.equal(noDeskRoundTrip.view.browser, false);

  // chatDefault:"off": switching Official -> CUWin without explicit lane enable keeps F/F
  const defaultOffSwitch = replay([
    '{"desktopEngine":"official","controlEnabled":true}',
    '{"desktopEngine":"wincu","controlEnabled":true}',
  ], chatOffGlobal, 200);
  assert.equal(defaultOffSwitch.view.enabled, true);
  assert.equal(defaultOffSwitch.view.wincuDesktop, false);
  assert.equal(defaultOffSwitch.view.browser, false);

  // Legacy /wincu off: explicit re-enable with lanes restores T/T, while bare engine switch never auto-enables
  const legacyOffThenEngine = replay(['off', '{"desktopEngine":"wincu","controlEnabled":true}'], chatOnGlobal, 200);
  assert.equal(legacyOffThenEngine.view.savedWincuDesktop, false);
  assert.equal(legacyOffThenEngine.view.savedWincuBrowser, false);
  const legacyOffThenReenable = replay(['off', '{"controlEnabled":true,"desktopEngine":"wincu","computerUse":true,"browser":true}'], chatOnGlobal, 200);
  assert.equal(legacyOffThenReenable.view.wincuDesktop, true);
  assert.equal(legacyOffThenReenable.view.browser, true);
}

// 7. Remembered last-chat-choice persistence, defaultControlEnabled toggle, and sessionless GET fallback
{
  // /wincu toggle on a chat that inherited remembered master=off with saved Browser-only restores controlEnabled=true
  assert.deepEqual(
    parseWincuCommandArgs('toggle', {
      computerUse: null,
      browser: null,
      defaultControlEnabled: false,
      defaultComputerUse: false,
      defaultBrowser: true,
      defaultDesktopEngine: 'wincu',
    }, { computerUseEnabled: true, browserEnabled: true, showChatControls: true, chatDefault: 'on' }),
    { computerUse: null, browser: null, controlEnabled: true },
    'toggle on remembered master=off with saved lanes must re-enable master rather than disabling again',
  );
  // /wincu toggle on remembered master=off with saved both-off flips to on
  assert.deepEqual(
    parseWincuCommandArgs('toggle', {
      computerUse: null,
      browser: null,
      defaultControlEnabled: false,
      defaultComputerUse: false,
      defaultBrowser: false,
      defaultDesktopEngine: 'wincu',
    }, { computerUseEnabled: true, browserEnabled: true, showChatControls: true, chatDefault: 'on' }),
    { computerUse: true, browser: true },
  );
  // R9 P0-1: Once an explicit override exists (e.g. /wincu on), defaultControlEnabled=false must NEVER block toggle/lane toggle!
  assert.deepEqual(
    parseWincuCommandArgs('toggle', {
      computerUse: true,
      browser: true,
      defaultControlEnabled: false,
      defaultComputerUse: true,
      defaultBrowser: true,
      defaultDesktopEngine: 'wincu',
    }, { computerUseEnabled: true, browserEnabled: true, showChatControls: true, chatDefault: 'on' }),
    { computerUse: false, browser: false },
    'toggle after /wincu on under remembered OFF must turn OFF',
  );
  assert.deepEqual(
    parseWincuCommandArgs('desktop toggle', {
      computerUse: true,
      browser: true,
      defaultControlEnabled: false,
      defaultComputerUse: false,
      defaultBrowser: false,
    }, startsOff),
    { computerUse: false, browser: true },
    'desktop toggle after /wincu on under chatDefault=off must disable desktop',
  );
  assert.deepEqual(
    parseWincuCommandArgs('toggle', {
      computerUse: false,
      browser: false,
      defaultControlEnabled: false,
      defaultComputerUse: false,
      defaultBrowser: true,
    }, { computerUseEnabled: true, browserEnabled: true, showChatControls: true, chatDefault: 'on' }),
    { computerUse: true, browser: true },
    'toggle after /wincu off on remembered OFF+Browser-only must re-enable',
  );
  // R9 P2-7: foldWincuSessionEvents forwards defaultControlEnabled + defaultDesktopEngine in replayCommand
  assert.deepEqual(
    foldWincuSessionEvents(
      [{ type: 'command/run', data: { name: 'wincu', args: ' toggle' } }],
      { computerUseEnabled: true, browserEnabled: true, showChatControls: true, chatDefault: 'on' },
      { fallback: { computerUse: false, browser: true, desktopEngine: 'wincu', controlEnabled: false } },
    ),
    { computerUse: null, browser: null, controlEnabled: true },
    'replayCommand must forward fallback.controlEnabled when folding /wincu toggle',
  );
  // R9 P1-5: viewSchema exposes overrideControlEnabled (and parses older checkpoints without it as null)
  const masterUnit = createSessionToolsProjectionUnit(() => chatOn);
  const mOff = masterUnit.apply(masterUnit.init(), { type: 'command/run', data: { name: 'wincu', args: ' {"controlEnabled":false}' } });
  assert.equal(masterUnit.view(mOff).overrideControlEnabled, false);
  const mOn = masterUnit.apply(mOff, { type: 'command/run', data: { name: 'wincu', args: ' {"controlEnabled":true}' } });
  assert.equal(masterUnit.view(mOn).overrideControlEnabled, true);

  // Normalization & persistence round-trip (including schemaVersion 2 sessionBaselines + R9 P1-6 path/symlink guards)
  assert.equal(normalizeLastChatChoice(null), null);
  assert.equal(normalizeLastChatChoice({ computerUse: 'yes', browser: true, controlEnabled: true }), null);
  assert.equal(writeLastChatChoice({ computerUse: true, browser: true, desktopEngine: 'wincu', controlEnabled: true }, { dataRoot: 'relative/path' }), null, 'Relative dataRoot rejected');
  assert.equal(writeLastChatChoice({ computerUse: true, browser: true, desktopEngine: 'wincu', controlEnabled: true }, { dataRoot: '\\\\server\\share\\dir' }), null, 'UNC dataRoot rejected');
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wcu-last-choice-'));
  try {
    assert.equal(readLastChatChoice({ dataRoot: tmpDir }), null);
    const saved = writeLastChatChoice(
      { computerUse: false, browser: true, desktopEngine: 'official', controlEnabled: false },
      { dataRoot: tmpDir, at: 1797500000123 },
    );
    assert.deepEqual(saved, {
      schemaVersion: 1,
      computerUse: false,
      browser: true,
      desktopEngine: 'official',
      controlEnabled: false,
      updatedAt: 1797500000123,
    });
    assert.deepEqual(readLastChatChoice({ dataRoot: tmpDir }), saved);
    // Schema v2 state with sessionBaselines round-trip & cleared lastChoice preserving baselines
    const v2 = writeChatChoiceState({
      lastChoice: null,
      sessionBaselines: {
        'sess-pinned-off': { computerUse: true, browser: true, desktopEngine: 'wincu', controlEnabled: false, pinnedAt: 1797500000456 },
      },
    }, { dataRoot: tmpDir });
    assert.equal(v2?.lastChoice, null);
    assert.equal(v2?.sessionBaselines['sess-pinned-off']?.controlEnabled, false);
    const v2Read = readChatChoiceState({ dataRoot: tmpDir });
    assert.equal(v2Read.lastChoice, null);
    assert.equal(v2Read.sessionBaselines['sess-pinned-off']?.controlEnabled, false);
    // Ancestor junction/symlink rejection (R9 P1-6)
    const linkParent = path.join(tmpDir, 'link-parent');
    const realTarget = path.join(tmpDir, 'real-target');
    const nestedViaLink = path.join(linkParent, 'nested');
    let symlinkCreated = false;
    try {
      writeChatChoiceState({ lastChoice: saved, sessionBaselines: {} }, { dataRoot: realTarget });
      symlinkSync(realTarget, linkParent, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {}
    if (symlinkCreated) {
      assert.equal(writeLastChatChoice(saved, { dataRoot: nestedViaLink }), null, 'Ancestor symlink/junction dataRoot must be refused');
      assert.equal(readLastChatChoice({ dataRoot: linkParent }), null, 'Symlink/junction dataRoot must be refused on read');
    }
    // Corrupt JSON fails closed to null
    writeFileSync(path.join(tmpDir, LAST_CHAT_CHOICE_FILENAME), '{corrupt', 'utf8');
    assert.equal(readLastChatChoice({ dataRoot: tmpDir }), null);
    assert.equal(clearLastChatChoice({ dataRoot: tmpDir }), true);
    assert.equal(readLastChatChoice({ dataRoot: tmpDir }), null);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // Sessionless GET /api/session-tools uses getDefaultFallback when provided
  const fallbackHandler = createSessionToolsHandler({
    getDefaultFallback: () => ({ computerUse: false, browser: true, desktopEngine: 'wincu', controlEnabled: false }),
    getGlobalDefaults: () => ({ computerUseEnabled: true, browserEnabled: true, showChatControls: true, chatDefault: 'on', desktopEngine: 'wincu' }),
  });
  const srv = http.createServer((req, res) => void fallbackHandler(req, res));
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}${SESSION_TOOLS_ROUTE}`, { headers: { 'x-wcu-request': '1' } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.enabled, false);
    assert.equal(body.defaultControlEnabled, false);
    assert.equal(body.defaultComputerUse, false);
    assert.equal(body.defaultBrowser, true);
    assert.equal(body.savedWincuDesktop, false);
    assert.equal(body.savedWincuBrowser, true);
  } finally {
    srv.close();
  }
}

console.log(JSON.stringify({ passed: true, unitAndHttpContracts: true }));
