// Real DSH host integration test for Issue #104 Part 2 (per-conversation real-time toggle,
// system-prompt/assemble filtering, agent.ctx.tools.restrict + Code Mode, tools/pre-execute,
// HTTP /api/session-tools, SessionPersistence round-trip, and 0.1.x legacy compatibility).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { hostTools } from '../mcp/host-compat.mjs';
import { executeNative, testAgentRegistrar } from './host-native-tools.mjs';

const modules = process.argv[2] || process.env.WCU_HOST_MODULES || path.join(os.homedir(), '.dsh', 'profiles', 'node_modules');
const require = createRequire(path.resolve(modules, '../package.json'));
const load = name => import(pathToFileURL(require.resolve(name)));

const [
  { Context },
  { SystemPrompt },
  { ToolRuntime },
  { createScope },
  sessionMod,
  persistencePlugin,
  { SessionProjectionRegistry },
  { CommandRuntime },
  { AgentRegistry },
  { WebServer },
] = await Promise.all([
  load('@deepseek-ai/cordis'),
  load('@deepseek-ai/dsh-system-prompt'),
  load('@deepseek-ai/dsh-tools'),
  load('@deepseek-ai/dsh-scope'),
  load('@deepseek-ai/dsh-session'),
  load('@deepseek-ai/dsh-session-persistence-jsonl'),
  load('@deepseek-ai/dsh-session-projection'),
  load('@deepseek-ai/dsh-commands'),
  load('@deepseek-ai/dsh-agent'),
  load('@deepseek-ai/dsh-host-webserver'),
]);

const SessionStore = sessionMod.SessionStore ?? (await load('@deepseek-ai/dsh-session-store')).SessionStore;
const legacyPersistence = typeof persistencePlugin.apply !== 'function';
const FileSettings = legacyPersistence ? (await load('@deepseek-ai/dsh-settings-file')).default : undefined;
const commandsInvariant = legacyPersistence ? await load('@deepseek-ai/dsh-commands/invariant') : undefined;
const eventsOf = session => session.snapshotEvents?.() ?? session.events;
// A host restriction can hide tools independently of the conversation switch.
async function checkScopedDoctor(host, agent, readNames, count) {
  const diagnose = async () => (await executeCommand(host.commandRuntime, agent, '/wincu doctor')).result.text;
  const names = () => readNames().filter(name => name.startsWith('mcp__wincu__'));
  const deny = names();
  assert.equal(deny.length, count);
  const visible = await diagnose();
  assert.match(visible, /Desktop control: ON(?: \(CUWin Plugin\))?, Browser control: ON|桌面操控 开(?:（CUWin 插件）)? · 浏览器操控 开/);
  assert.doesNotMatch(visible, /当前工具列表中没有|missing from this chat|暂时无法确认|could not be verified/);
  const limited = agent.ctx.inject(['tools'], ctx => ctx.tools.restrict({ deny }));
  try {
    await limited;
    assert.deepEqual(names(), []);
    const hidden = await diagnose();
    assert.match(hidden, /当前工具列表中没有 CUWin，请检查本对话的工具权限|missing from this chat’s tool list\. Check the tool permissions for this chat/);
    assert.ok(hidden.split('\n')[0].endsWith(' · ' + visible.split('\n')[0]));
  } finally { await limited.dispose(); }
  assert.deepEqual(names(), deny);
}

function executeCommand(runtime, agent, line) {
  const signal = new AbortController().signal;
  return CommandRuntime.prototype.execute.length === 3
    ? runtime.execute(agent, line, signal)
    : runtime.execute(agent, line, [], signal);
}
// Command rows are written in DSH's language. This harness has no DSH locale,
// so the plugin reads the system language: English on CI, Chinese on a Chinese
// Windows. Both spellings of one state match.
const statusRe = (desktop, browser) => new RegExp(
  `Desktop control: ${desktop ? 'ON' : 'OFF'}, Browser control: ${browser ? 'ON' : 'OFF'}`
  + `|桌面操控 ${desktop ? '开' : '关'} · 浏览器操控 ${browser ? '开' : '关'}`);
const pausedStatusRe = /This chat uses the global settings\.|。本对话沿用全局设置$/;
const disabledToggleRe = /This chat uses the global settings|本对话沿用全局设置/;
// Dual-read patterns covering both legacy (0.7.x and earlier) and new canonical status lines.
const dualReadStatusRe = (desktop, browser) => new RegExp(
  `(?:Desktop Computer Use|Desktop control): ${desktop ? 'ON' : 'OFF'}(?: \\(disabled globally\\))?, (?:Browser Use|Browser control): ${browser ? 'ON' : 'OFF'}(?: \\(disabled globally\\))?`
  + `|桌面操控 ${desktop ? '开' : '关'}(?:（设置中已关闭）)? · 浏览器操控 ${browser ? '开' : '关'}(?:（设置中已关闭）)?`);
const dualReadPausedRe = /Per-chat switches are off|This chat uses the global settings|follows the settings|没打开“对话开关”|本对话按设置执行|本对话沿用全局设置/;

let InvariantRegistry, WorkerThreadCodeRuntime, PersistedSessionDataService, ToolStep;
try { ({ InvariantRegistry } = await load('@deepseek-ai/dsh-invariants')); } catch {}
try { ({ WorkerThreadCodeRuntime } = await load('@deepseek-ai/dsh-code-runtime-worker-thread')); } catch {}
try { ({ PersistedSessionDataService } = await load('@deepseek-ai/dsh-session-data-persisted')); } catch {}
try { ({ ToolStep } = await load('@deepseek-ai/dsh-tools/pipeline')); } catch {}
let NativeToolExecutor;
try { NativeToolExecutor = await load('@deepseek-ai/dsh-tool-executor-native'); } catch {}
if (!NativeToolExecutor) {
  try { NativeToolExecutor = await load('@deepseek-ai/dsh-tool-registry-native'); } catch {}
}
let ptc;
try { ptc = await load('@deepseek-ai/dsh-tool-executor-ptc'); } catch {}
if (!ptc) {
  try { ptc = await load('@deepseek-ai/dsh-tool-registry-ptc'); } catch {}
}

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-session-toggle-'));
const pluginRoot = path.join(root, 'plugin');
const psSpawnLog = path.join(root, 'ps-spawns.log');
const psReqLog = path.join(root, 'ps-reqs.jsonl');
const persistRoot = path.join(root, 'sessions-persist');
const testDataDir = path.join(root, 'wcu-data');
const clearRememberedChoice = () => rm(path.join(testDataDir, 'last-chat-choice.json'), { force: true }).catch(() => {});
await mkdir(persistRoot, { recursive: true });
await mkdir(testDataDir, { recursive: true });

const oldEnv = {
  NODE_ENV: process.env.NODE_ENV,
  WCU_TEST_NO_TAKEOVER: process.env.WCU_TEST_NO_TAKEOVER,
  WCU_BROWSER_HEADLESS: process.env.WCU_BROWSER_HEADLESS,
  WCU_BROWSER_VISIBLE: process.env.WCU_BROWSER_VISIBLE,
  WCU_DATA_DIR: process.env.WCU_DATA_DIR,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
};
process.env.NODE_ENV = 'test';
process.env.WCU_TEST_NO_TAKEOVER = '1';
process.env.WCU_BROWSER_HEADLESS = '1';
process.env.WCU_BROWSER_VISIBLE = '0';
process.env.WCU_DATA_DIR = testDataDir;
process.env.TEMP = root;
process.env.TMP = root;

try {
  for (const entry of ['mcp', 'scripts', 'extension', 'extension-host', 'package.json', 'docs']) {
    await cp(new URL('../' + entry, import.meta.url), path.join(pluginRoot, entry), {
      recursive: true,
      filter: src => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(src))) && !String(src).endsWith('.file-log.lock'),
    });
  }
  const peers = path.join(pluginRoot, 'node_modules/@deepseek-ai');
  await mkdir(peers, { recursive: true });
  for (const name of ['schemastery', 'cosmokit', 'dsh-mcp-client']) {
    await symlink(path.dirname(require.resolve('@deepseek-ai/' + name + '/package.json')), path.join(peers, name), 'junction');
  }

  await writeFile(path.join(pluginRoot, 'scripts/windows-uia.ps1'), `param([switch]$Persistent)
[IO.File]::AppendAllText('${psSpawnLog.replaceAll("'", "''")}', "spawned\`n")
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress))
while($null -ne ($line=[Console]::In.ReadLine())) {
  [IO.File]::AppendAllText('${psReqLog.replaceAll("'", "''")}', $line + [char]10)
  $r=$line | ConvertFrom-Json
  $wins = if ($r.action -eq 'list_windows') { @(@{nativeWindowHandle=12345;title='DummyWin';name='DummyWin';processId=999}) } else { @() }
  [Console]::WriteLine((@{id=$r.id;ok=$true;action=$r.action;windows=$wins;verification='sent'} | ConvertTo-Json -Depth 20 -Compress))
}
`);

  const until = async (fn, ms = 30000, label = 'condition') => {
    const deadline = Date.now() + ms;
    while (!await fn()) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for: ' + label);
      await new Promise(r => setTimeout(r, 30));
    }
  };
  const psRequestCount = async () => (await readFile(psReqLog, 'utf8').catch(() => '')).split(/\r?\n/).filter(Boolean).length;
  const psSpawnCount = async () => (await readFile(psSpawnLog, 'utf8').catch(() => '')).split(/\r?\n/).filter(Boolean).length;

  const createFullHost = async (pluginConfig = {}, {
    toolMode = 'native',
    ptcRuntime,
    pluginPackages,
    profileContextOverride,
    customPluginRoot,
    waitForTools = true,
    beforePlugin,
  } = {}) => {
    // The scenarios switch tools per conversation, which needs the chat switch
    // on in settings (it is off by default; Scenario 16 covers it off).
    const config = { showChatControls: true, ...pluginConfig };
    const ctx = new Context();
    if (InvariantRegistry) await ctx.plugin(InvariantRegistry);
    if (!legacyPersistence) {
      await ctx.plugin(persistencePlugin, { root: persistRoot, compression: 'none' });
    }
    if (PersistedSessionDataService) await ctx.plugin(PersistedSessionDataService);
    await ctx.plugin(SessionStore);
    await ctx.plugin(SystemPrompt);
    await ctx.plugin(ToolRuntime, NativeToolExecutor ? {} : { mode: toolMode });
    if (ptc && toolMode === 'code') {
      // Only the real executor/registry's rendered SDK is under test unless a custom runtime is supplied.
      ctx.provide('ptcRuntime', ptcRuntime ?? { language: 'typescript', programFormat: 'function-body' });
      await ctx.plugin(ptc);
    } else if (NativeToolExecutor) {
      await ctx.plugin(NativeToolExecutor);
    }
    await ctx.plugin(SessionProjectionRegistry);
    await ctx.plugin(CommandRuntime);
    await ctx.plugin(AgentRegistry);
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
    ctx.on('webserver/authorize', () => ({ kind: 'allow', peer: { signal: new AbortController().signal } }), { global: true });
    if (legacyPersistence) {
      await ctx.plugin(persistencePlugin.JsonlSessionPersistence, { root: persistRoot, compression: 'none' });
    }
    if (commandsInvariant) await ctx.plugin(commandsInvariant);
    if (WorkerThreadCodeRuntime) await ctx.plugin(WorkerThreadCodeRuntime);
    if (pluginPackages) ctx.provide('pluginPackages', pluginPackages);
    ctx.provide('profileContext', profileContextOverride ?? { home: root, dir: root, name: 'm3-test-profile' });

    const sessions = ctx.get('sessions');
    const systemPrompt = ctx.get('systemPrompt');
    const tools = ctx.get('tools');
    const sessionProjections = ctx.get('sessionProjections');
    const commandRuntime = ctx.get('commands');
    const registerAgent = await testAgentRegistrar(ctx, load);
    const webServer = ctx.get('webServer');
    let sessionToolsPostBodyDone = 0;
    let wincuSlashEnqueued = 0;
    const origWebRegister = webServer.register.bind(webServer);
    webServer.register = (route) => {
      if (route?.path === '/dsh-computer-use-win/api/session-tools' && typeof route.handler === 'function') {
        const origHandler = route.handler;
        return origWebRegister({
          ...route,
          handler: (req, res, ...rest) => {
            if (String(req?.method || '').toUpperCase() === 'POST' && typeof req?.[Symbol.asyncIterator] === 'function') {
              const origIter = req[Symbol.asyncIterator].bind(req);
              req[Symbol.asyncIterator] = async function* () {
                yield* origIter();
                sessionToolsPostBodyDone += 1;
              };
            }
            return origHandler(req, res, ...rest);
          },
        });
      }
      return origWebRegister(route);
    };
    const origCommandRegister = commandRuntime.register.bind(commandRuntime);
    commandRuntime.register = (cmd) => {
      if (cmd?.name === 'wincu' && typeof cmd.handler === 'function') {
        const origHandler = cmd.handler;
        return origCommandRegister({
          ...cmd,
          handler: (...args) => {
            const out = origHandler(...args);
            wincuSlashEnqueued += 1;
            return out;
          },
        });
      }
      return origCommandRegister(cmd);
    };

    // Synthetic mcp:wincu section simulating DSH 0.2.x MCP instructions registration
    const { buildServerInstructions } = await import(pathToFileURL(path.join(pluginRoot, 'mcp/settings.mjs')));
    const { enabledToolsForSettings, normalizeSettings } = await import(pathToFileURL(path.join(pluginRoot, 'mcp/settings.mjs')));
    const normalized = normalizeSettings(config);
    const globalInstructions = buildServerInstructions(normalized, enabledToolsForSettings(normalized));
    if (globalInstructions) {
      systemPrompt.section({ name: 'mcp:wincu', order: 60, text: globalInstructions });
    }

    const activePluginRoot = customPluginRoot ?? pluginRoot;
    const adapter = await import(pathToFileURL(path.join(activePluginRoot, 'mcp/dsh-plugin.mjs')));
    if (typeof beforePlugin === 'function') await beforePlugin({ ctx, tools, systemPrompt });
    const originalDefinitions = Object.getOwnPropertyDescriptor(tools, 'definitions');
    const originalAssemble = Object.getOwnPropertyDescriptor(systemPrompt, 'assemble');
    const originalVisible = Object.getOwnPropertyDescriptor(tools, 'visible');
    const regMethod = typeof tools.getRegistration === 'function' ? 'getRegistration' : 'registered';
    const originalReg = Object.getOwnPropertyDescriptor(tools, regMethod);
    const adapterFork = ctx.plugin(adapter, { indicatorEnabled: false, progressOverlayEnabled: false, ...config });
    await adapterFork;
    await until(() => Boolean(webServer.port), 15000, 'WebServer port');
    const hasRegisteredWincuTool = () => typeof tools.names === 'function'
      ? [...tools.names().known].some(n => n.startsWith('mcp__wincu__'))
      : hostTools(tools).some(t => t.name.startsWith('mcp__wincu__'));
    if (waitForTools) await until(hasRegisteredWincuTool, 30000, 'MCP tools registered');

    const created = [];
    const sessionHandles = new WeakMap();
    const openedSessions = [];
    const createSession = async (id, options) => {
      if (typeof sessions.create === 'function') {
        return options ? sessions.create(id, options) : sessions.create(id);
      }
      const sessionData = ctx.get('sessionData');
      const data = await sessionData.create(id, options?.meta, {});
      const session = sessions.prepare(data, { mode: 'create' });
      await data.flush();
      const detach = sessions.enter(session);
      sessions.announce(session);
      const entry = { data, detach };
      sessionHandles.set(session, entry);
      openedSessions.push(entry);
      return session;
    };
    const forkSession = async (parentSession, childId) => {
      if (typeof sessions.fork === 'function') {
        return sessions.fork(parentSession, undefined, childId);
      }
      const parentEntry = sessionHandles.get(parentSession);
      const evs = eventsOf(parentSession);
      const childData = await parentEntry.data.fork(childId, { at: evs.length - 1 });
      const child = sessions.prepare(childData, { mode: 'create' });
      await childData.flush();
      const detach = sessions.enter(child);
      sessions.announce(child);
      const entry = { data: childData, detach };
      sessionHandles.set(child, entry);
      openedSessions.push(entry);
      return child;
    };
    // options: DSH's own creation options, e.g. { meta: { createdAt, parentSession, origin } }.
    const makeAgent = async (id, options) => {
      const session = await createSession(id, options);
      const agent = { id, session };
      const scope = createScope(ctx, agent);
      agent.ctx = scope.ctx;
      const unregister = registerAgent(agent);
      await unregister;
      created.push({ agent, session, scope, unregister });
      return { agent, session };
    };
    const assemblePrompt = async (agent) => {
      const toolStep = ToolStep && typeof ToolStep.capture === 'function' ? ToolStep.capture(tools, agent) : undefined;
      return systemPrompt.assemble(toolStep ? { agent, scope: agent, toolStep } : { agent, scope: agent });
    };
    const executeTool = async (agent, shortName, args = {}) => {
      const name = shortName.startsWith('mcp__wincu__') ? shortName : `mcp__wincu__windows_computer_use_${shortName}`;
      const callId = 'test-' + Math.random().toString(36).slice(2, 9);
      return executeNative(tools, callId, name, args, agent);
    };
    const dispose = async () => {
      for (const item of created) {
        try { await item.unregister(); } catch {}
        try { item.scope.dispose(); } catch {}
      }
      for (const entry of openedSessions) {
        try { entry.detach(); } catch {}
        try { await entry.data.close(); } catch {}
      }
      try {
        await adapterFork.dispose();
        assert.deepEqual(Object.getOwnPropertyDescriptor(systemPrompt, 'assemble'), originalAssemble,
          'Unloading Wincu must restore the host prompt assembler');
        assert.deepEqual(Object.getOwnPropertyDescriptor(tools, 'definitions'), originalDefinitions,
          'Unloading Wincu must restore the host definitions accessor');
        assert.deepEqual(Object.getOwnPropertyDescriptor(tools, 'visible'), originalVisible,
          'Unloading Wincu must restore the host tools.visible accessor');
        assert.deepEqual(Object.getOwnPropertyDescriptor(tools, regMethod), originalReg,
          `Unloading Wincu must restore the host tools.${regMethod} accessor`);
      } finally {
        await ctx.fiber.dispose();
      }
    };
    const saveSession = async session => {
      // The 0.1 fixture routes session writes automatically. On 0.2 the owner holds a handle. On 0.3 PersistedSessionData flushes its handle.
      if (legacyPersistence) return;
      if (ctx.get('sessionData')) {
        await sessions.flush(session);
        return;
      }
      const handle = await ctx.sessionPersistence.create(session.header, { inheritedEventCount: session.inheritedEventCount });
      try { await handle.append(eventsOf(session)); } finally { await handle.close(); }
    };
    const reloadSession = async id => {
      if (legacyPersistence) return ctx.sessionPersistence.prepare(id);
      if (typeof sessions.create !== 'function') {
        const sessionData = ctx.get('sessionData');
        const data = await sessionData.open(id, { mode: 'write' });
        const session = sessions.prepare(data, { mode: 'restore' });
        await data.flush();
        const detach = sessions.enter(session);
        sessions.announce(session);
        const entry = { data, detach };
        sessionHandles.set(session, entry);
        openedSessions.push(entry);
        return {
          session,
          dispose: async () => {
            detach();
            await data.close();
          },
        };
      }
      const handle = await ctx.sessionPersistence.open(id, 'read');
      try {
        const { events, eventState } = await handle.read();
        const session = sessions.create(id, { seed: events, eventState, meta: handle.header, inheritedEventCount: handle.inheritedEventCount });
        return { session };
      } finally { await handle.close(); }
    };
    return {
      adapter,
      adapterFork,
      ctx,
      createSession,
      forkSession,
      assemblePrompt,
      saveSession,
      reloadSession,
      sessions,
      systemPrompt,
      tools,
      sessionProjections,
      commandRuntime,
      registerAgent,
      webServer,
      baseUrl: `http://127.0.0.1:${webServer.port}`,
      sessionToolsPostBodyDone: () => sessionToolsPostBodyDone,
      wincuSlashEnqueued: () => wincuSlashEnqueued,
      makeAgent,
      executeTool,
      dispose,
    };
  };

  // === Scenario 1-4, 6, 7, 8 on full global config ===
  const host = await createFullHost({ toolPreset: 'full' });
  const expectProjView = (actual, expected) => {
    const cu = expected.computerUse;
    const br = expected.browser;
    const savedCU = expected.overrideComputerUse === null || expected.overrideComputerUse === undefined ? true : expected.overrideComputerUse;
    const savedBR = expected.overrideBrowser === null || expected.overrideBrowser === undefined ? true : expected.overrideBrowser;
    assert.deepEqual(actual, {
      enabled: expected.enabled ?? (cu || br || savedCU || savedBR),
      savedWincuDesktop: expected.savedWincuDesktop ?? savedCU,
      savedWincuBrowser: expected.savedWincuBrowser ?? savedBR,
      priorCuwinUsage: expected.priorCuwinUsage ?? true,
      desktopEngine: 'wincu',
      effectiveDesktopEngine: cu ? 'wincu' : 'none',
      overrideDesktopEngine: null,
      overrideControlEnabled: null,
      officialCuaAvailable: false,
      wincuDesktop: cu,
      officialDesktop: false,
      ...expected,
    });
  };
  try {
    const initialGlobalCount = hostTools(host.tools).filter(t => t.name.startsWith('mcp__wincu__')).length;
    assert.equal(initialGlobalCount, 26);

    const { agent: agentA, session: sessionA } = await host.makeAgent('sess-a');
    const { agent: agentB, session: sessionB } = await host.makeAgent('sess-b');

    // 1. Default projection state inherits global (true, true); fresh data dir has priorCuwinUsage=false
    expectProjView(host.sessionProjections.snapshot(sessionA).values.wincu, {
      computerUse: true,
      browser: true,
      globalComputerUse: true,
      globalBrowser: true,
      overrideComputerUse: null,
      overrideBrowser: null,
      priorCuwinUsage: false,
    });

    // Baseline prompt sizes
    const baseAssemblyA = await host.systemPrompt.assemble({ agent: agentA, scope: agentA });
    const baseCharsA = JSON.stringify(baseAssemblyA).length;
    assert.equal(baseAssemblyA.tools.filter(t => t.name.startsWith('mcp__wincu__')).length, 26);
    assert.ok(baseAssemblyA.sections.some(s => s.name === 'mcp:wincu'));

    // 2. Toggle sessionA OFF via /wincu off command -> two-session isolation
    const cmdRes = await executeCommand(host.commandRuntime, agentA, '/wincu off');
    assert.equal(cmdRes.result.kind, 'success');
    expectProjView(host.sessionProjections.snapshot(sessionA).values.wincu, {
      computerUse: false,
      browser: false,
      globalComputerUse: true,
      globalBrowser: true,
      overrideComputerUse: false,
      overrideBrowser: false,
      priorCuwinUsage: false,
    });
    assert.deepEqual(host.sessionProjections.snapshot(sessionB).values.wincu.computerUse, true);
    if (typeof host.sessionProjections.viewCheckpoint === 'function') {
      const registry = host.sessionProjections;
      const checkpoint = JSON.parse(JSON.stringify(registry.checkpoint(sessionA)));
      const view = registry.snapshot(sessionA).values.wincu;
      assert.deepEqual(registry.viewCheckpoint(checkpoint).wincu, view);
      const floor = registry.restoreFloor(checkpoint);
      const restored = registry.restore(checkpoint, eventsOf(sessionA).slice(floor), floor, sessionA.header, sessionA.inheritedEventCount);
      assert.deepEqual(restored.snapshot.values.wincu, view);
      assert.deepEqual(restored.checkpoint.wincu.val, { computerUse: false, browser: false });
    }

    const offAssemblyA = await host.systemPrompt.assemble({ agent: agentA, scope: agentA });
    const offCharsA = JSON.stringify(offAssemblyA).length;
    assert.equal(offAssemblyA.tools.filter(t => t.name.startsWith('mcp__wincu__')).length, 0);
    assert.equal(offAssemblyA.sections.some(s => s.name === 'mcp:wincu'), false);
    assert.ok(offCharsA < baseCharsA / 2, `Expected substantial prompt reduction (${offCharsA} < ${baseCharsA})`);

    // sessionB stays completely unaffected
    const assemblyB = await host.systemPrompt.assemble({ agent: agentB, scope: agentB });
    assert.equal(assemblyB.tools.filter(t => t.name.startsWith('mcp__wincu__')).length, 26);
    assert.ok(assemblyB.sections.some(s => s.name === 'mcp:wincu'));

    // hostTools(tools, agentA) is empty while global remains 26 (no MCP server restart)
    assert.equal(hostTools(host.tools, agentA).filter(t => t.name.startsWith('mcp__wincu__')).length, 0);
    for (const [agent, enabled] of [[agentA, false], [agentB, true]]) {
      const diagnosis = await executeCommand(host.commandRuntime, agent, '/wincu doctor');
      assert.equal(diagnosis.result.kind, 'success');
      assert.match(diagnosis.result.text, statusRe(enabled, enabled));
      assert.match(diagnosis.result.text, /全局自检|Global Doctor/);
      assert.doesNotMatch(diagnosis.result.text, /当前工具列表中没有|missing from this chat/);
    }
    await checkScopedDoctor(host, agentB, () => hostTools(host.tools, agentB).map(t => t.name), 26);
    assert.equal(hostTools(host.tools).filter(t => t.name.startsWith('mcp__wincu__')).length, 26);

    // tools.execute(agentA) & tools/pre-execute waterfall fail closed with 0 PS spawns
    const psBefore = await psSpawnCount();
    const deniedExec = await host.executeTool(agentA, 'click', { x: 10, y: 10 });
    assert.equal(deniedExec.isError, true);
    assert.match(JSON.stringify(deniedExec), /UNKNOWN_TOOL|WCU_DISABLED_IN_SESSION/);
    const directVerdict = await host.ctx.waterfall(agentA, 'tools/pre-execute', {
      name: 'mcp__wincu__windows_computer_use_click',
      arguments: '{"x":10,"y":10}',
      agent: agentA,
    }, () => Promise.resolve({ kind: 'allow' }));
    assert.equal(directVerdict.kind, 'deny');
    assert.match(directVerdict.reason, /WCU_DISABLED_IN_SESSION/);
    assert.equal(await psSpawnCount(), psBefore);

    // sessionB executes wait cleanly
    const okB = await host.executeTool(agentB, 'wait', { milliseconds: 1 });
    assert.notEqual(okB.isError, true);

    // 3a. Partial component mode (F, T): Computer Use OFF, Browser Use ON via HTTP POST
    const postFT = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ sessionId: sessionA.id, computerUse: false, browser: true }),
    });
    assert.equal(postFT.status, 200);
    const ftBody = await postFT.json();
    assert.equal(ftBody.computerUse, false);
    assert.equal(ftBody.browser, true);

    const ftAssemblyA = await host.systemPrompt.assemble({ agent: agentA, scope: agentA });
    const ftWincuTools = ftAssemblyA.tools.filter(t => t.name.startsWith('mcp__wincu__'));
    assert.equal(ftWincuTools.length, 23);
    assert.equal(ftWincuTools.some(t => t.name.endsWith('_launch_app') || t.name.endsWith('_ocr') || t.name.endsWith('_move_window')), false);
    const ftSetVal = ftWincuTools.find(t => t.name.endsWith('_set_value'));
    assert.ok(ftSetVal.parameters.properties.browserTab);
    assert.equal(ftSetVal.parameters.properties.nativeWindowHandle, undefined);
    assert.equal(ftSetVal.parameters.properties.fallbackType, undefined);
    if (typeof host.tools.setRoot === 'function') {
      const real = host.tools.get(ftSetVal.name, agentA);
      const toolStep = ToolStep.capture(host.tools, agentA);
      const view = await host.systemPrompt.assemble({agent:agentA,scope:agentA,toolStep});
      assert.equal(view.tools.find(t=>t.name===ftSetVal.name).parameters.properties.nativeWindowHandle, undefined);
      assert.ok(real.parameters.properties.nativeWindowHandle);
      assert.ok(toolStep.declares(real), 'Prompt projection must preserve the tool identity captured for execution');
    }
    if (NativeToolExecutor && typeof host.tools.definitions === 'function') {
      const real = host.tools.get(ftSetVal.name, agentA);
      const step = { view(scope) {
        assert.equal(scope, agentA);
        return new Map([[ftSetVal.name, real]]);
      } };
      const visible = host.tools.definitions(agentA, step);
      assert.deepEqual(visible.map(tool => tool.name), [ftSetVal.name]);
      assert.equal(visible[0].parameters.properties.nativeWindowHandle, undefined);
      assert.equal(host.tools.executable(ftSetVal.name, agentA, step), real);
      assert.ok(real.parameters.properties.nativeWindowHandle, 'The registered schema stays available to other sessions');
    }
    const ftWaitFor = ftWincuTools.find(t => t.name.endsWith('_wait_for'));
    assert.deepEqual(ftWaitFor.parameters.properties.condition.enum, ['element', 'text', 'url', 'network_idle', 'network_status']);
    const ftSection = ftAssemblyA.sections.find(s => s.name === 'mcp:wincu')?.text ?? '';
    assert.match(ftSection, /Browser-only policy/i);
    assert.doesNotMatch(ftSection, /Excel:|Computer Use is the fallback/i);

    assert.equal(hostTools(host.tools, agentA).filter(t => t.name.startsWith('mcp__wincu__')).length, 23);
    // Desktop calls denied with WCU_DISABLED_IN_SESSION, wait allowed
    const psBeforeFT = await psRequestCount();
    const deniedDesktopClick = await host.executeTool(agentA, 'click', { x: 10, y: 10 });
    assert.equal(deniedDesktopClick.isError, true);
    assert.match(JSON.stringify(deniedDesktopClick), /WCU_DISABLED_IN_SESSION/);
    const deniedBatchDesktop = await host.executeTool(agentA, 'batch', { steps: [{ action: 'click', arguments: { x: 5, y: 5 } }] });
    assert.equal(deniedBatchDesktop.isError, true);
    assert.match(JSON.stringify(deniedBatchDesktop), /WCU_DISABLED_IN_SESSION/);
    const deniedEnableDesktop = await host.executeTool(agentA, 'tools', { operation: 'enable', names: ['launch_app'] });
    assert.equal(deniedEnableDesktop.isError, true);
    assert.match(JSON.stringify(deniedEnableDesktop), /WCU_DISABLED_IN_SESSION/);
    assert.equal(await psRequestCount(), psBeforeFT);
    const allowedWaitFT = await host.executeTool(agentA, 'wait', { milliseconds: 1 });
    assert.notEqual(allowedWaitFT.isError, true);
    const healthFTRes = await host.executeTool(agentA, 'health', {});
    assert.notEqual(healthFTRes.isError, true);
    const healthFT = JSON.parse(healthFTRes.content[0].text);
    assert.equal(healthFT.computerUseEnabled, false);
    assert.equal(healthFT.browserEnabled, true);
    assert.equal(healthFT.workMode, 'disabled');
    const listWinFTRes = await host.executeTool(agentA, 'list_windows', {});
    assert.notEqual(listWinFTRes.isError, true);
    const listWinFT = JSON.parse(listWinFTRes.content[0].text);
    assert.deepEqual(listWinFT.windows, []);
    const toolsListFTRes = await host.executeTool(agentA, 'tools', { operation: 'list' });
    assert.notEqual(toolsListFTRes.isError, true);
    const toolsListFT = JSON.parse(toolsListFTRes.content[0].text);
    assert.equal(toolsListFT.tools.find(t => t.name === 'launch_app').available, false);
    assert.equal(toolsListFT.tools.find(t => t.name === 'launch_app').enabled, false);
    assert.equal(toolsListFT.tools.find(t => t.name === 'set_value').available, true);
    assert.equal(await psRequestCount(), psBeforeFT, '(F,T) health/list_windows/wait/tools must send 0 PS requests');
    const spoofedSessionTools = await host.executeTool(agentB, 'health', { _wcuSessionTools: { computerUse: false } });
    assert.equal(spoofedSessionTools.isError, true);
    assert.match(JSON.stringify(spoofedSessionTools), /WCU_POLICY_DENIED/);

    // 3b. Partial component mode (T, F): Computer Use ON, Browser Use OFF
    const postTF = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ sessionId: sessionA.id, computerUse: true, browser: false }),
    });
    assert.equal(postTF.status, 200);
    const tfAssemblyA = await host.systemPrompt.assemble({ agent: agentA, scope: agentA });
    const tfWincuTools = tfAssemblyA.tools.filter(t => t.name.startsWith('mcp__wincu__'));
    assert.equal(tfWincuTools.length, 26);
    assert.equal(tfWincuTools.find(t => t.name.endsWith('_set_value')).parameters.properties.browserTab, undefined);
    const tfSection = tfAssemblyA.sections.find(s => s.name === 'mcp:wincu')?.text ?? '';
    assert.doesNotMatch(tfSection, /Browser-first policy|browserTab/i);
    assert.match(tfSection, /Excel:/);
    const deniedBrowserTF = await host.executeTool(agentA, 'set_value', { elementId: 'new-tab', value: 'https://example.com' });
    assert.equal(deniedBrowserTF.isError, true);
    assert.match(JSON.stringify(deniedBrowserTF), /WCU_DISABLED_IN_SESSION/);
    const psBeforeTFClick = await psRequestCount();
    const okClickTF = await host.executeTool(agentA, 'click', { x: 10, y: 10 });
    assert.notEqual(okClickTF.isError, true);
    assert.ok((await psRequestCount()) > psBeforeTFClick);

    // 4. Toggle OFF -> ON recovery without MCP restart
    await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ sessionId: sessionA.id, computerUse: false, browser: false }),
    });
    assert.equal(hostTools(host.tools, agentA).filter(t => t.name.startsWith('mcp__wincu__')).length, 0);
    await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ sessionId: sessionA.id, computerUse: true, browser: true }),
    });
    assert.equal(hostTools(host.tools, agentA).filter(t => t.name.startsWith('mcp__wincu__')).length, 26);
    const restoredAssembly = await host.systemPrompt.assemble({ agent: agentA, scope: agentA });
    assert.equal(restoredAssembly.tools.filter(t => t.name.startsWith('mcp__wincu__')).length, 26);
    assert.ok(restoredAssembly.sections.some(s => s.name === 'mcp:wincu'));

    // 6. Code Mode sdkSchemas isolation + non-gated tools/execute TOCTOU
    const toctouExec = {
      name: 'mcp__wincu__windows_computer_use_screenshot',
      arguments: {},
      agent: agentB,
    };
    const toctouPre = await host.ctx.waterfall(agentB, 'tools/pre-execute', toctouExec, () => Promise.resolve({ kind: 'allow' }));
    assert.equal(toctouPre.kind, 'allow');
    const toctouOff = await executeCommand(host.commandRuntime, agentB, '/wincu off');
    assert.equal(toctouOff.result.kind, 'success');
    let toctouNextRan = false;
    await assert.rejects(
      host.ctx.waterfall(agentB, 'tools/execute', toctouExec, () => { toctouNextRan = true; return Promise.resolve({ ok: true }); }),
      /WCU_DISABLED_IN_SESSION/,
    );
    assert.equal(toctouNextRan, false, 'Non-gated tools/execute must fail closed after session toggle OFF');
    const toctouListArgs = {};
    const toctouListExec = {
      name: 'mcp__wincu__windows_computer_use_list_windows',
      arguments: toctouListArgs,
      agent: agentB,
    };
    await executeCommand(host.commandRuntime, agentB, '/wincu on');
    assert.equal((await host.ctx.waterfall(agentB, 'tools/pre-execute', toctouListExec, () => Promise.resolve({ kind: 'allow' }))).kind, 'allow');
    await executeCommand(host.commandRuntime, agentB, '/wincu desktop off');
    let observedScopedInExecute;
    await host.ctx.waterfall(agentB, 'tools/execute', toctouListExec, () => {
      observedScopedInExecute = toctouListExec.arguments._wcuSessionTools;
      return Promise.resolve({ ok: true });
    });
    assert.deepEqual(observedScopedInExecute, { computerUse: false, browser: true });
    assert.equal(Object.hasOwn(toctouListExec.arguments, '_wcuSessionTools'), false);
    assert.equal(toctouListExec.arguments, toctouListArgs);
    await executeCommand(host.commandRuntime, agentB, '/wincu on');

    if (WorkerThreadCodeRuntime) {
      const codeOff = await executeCommand(host.commandRuntime, agentA, '/wincu off');
      assert.equal(codeOff.result.kind, 'success');
      let disposeCode = () => {};
      const codeFork = agentA.ctx.inject(['tools', 'systemPrompt'], scopedCtx => {
        disposeCode = scopedCtx.tools.presentAs('code');
      });
      await codeFork;
      assert.equal(host.tools.sdkSchemas(agentA).filter(t => t.name.startsWith('mcp__wincu__')).length, 0);
      const codeAssembly = await host.systemPrompt.assemble({ agent: agentA, scope: agentA });
      const sdkSectionText = codeAssembly.sections.find(s => s.name === 'tools:sdk')?.text ?? '';
      assert.ok(sdkSectionText.length > 0, 'tools:sdk section must be materialized when presentAs("code") is active');
      assert.doesNotMatch(sdkSectionText, /windows_computer_use_/);

      // Unregistered agent in scoped presentAs('code') entering system-prompt/assemble is restricted on turn 1
      const unregSession = await host.createSession('sess-unreg-code');
      const unregAgent = { id: 'sess-unreg-code', session: unregSession };
      const unregScope = createScope(host.ctx, unregAgent);
      unregAgent.ctx = unregScope.ctx;
      const disposeUnregCode = unregAgent.ctx.inject(['tools', 'systemPrompt'], scopedCtx => scopedCtx.tools.presentAs('code'));
      await disposeUnregCode;
      await executeCommand(host.commandRuntime, unregAgent, '/wincu off');
      const firstTurnAssembly = await host.systemPrompt.assemble({ agent: unregAgent, scope: unregAgent });
      const firstTurnSdk = firstTurnAssembly.sections.find(s => s.name === 'tools:sdk')?.text ?? '';
      assert.ok(firstTurnSdk.length > 0, 'Unregistered agent tools:sdk section must be materialized');
      assert.doesNotMatch(firstTurnSdk, /windows_computer_use_/);
      disposeUnregCode?.dispose?.();
      unregScope.dispose();

      await executeCommand(host.commandRuntime, agentA, '/wincu on');
      await checkScopedDoctor(host, agentA, () => host.tools.sdkSchemas(agentA).map(t => t.name), 26);
      disposeCode();
      codeFork?.dispose?.();
    }

    // 7. HTTP route security & rapid POSTs
    const unauth = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: sessionA.id, computerUse: false }),
    });
    assert.equal(unauth.status, 403);
    const crossSite = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1', 'sec-fetch-site': 'cross-site' },
      body: JSON.stringify({ sessionId: sessionA.id, computerUse: false }),
    });
    assert.equal(crossSite.status, 403);
    const badMethod = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
      method: 'DELETE',
      headers: { 'x-wcu-request': '1' },
    });
    assert.equal(badMethod.status, 405);
    const badJson = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: '{invalid',
    });
    assert.equal(badJson.status, 400);

    // Leave sessionA with (false, true) via POST and flush persistence for Scenario 8
    const finalPost = await fetch(`${host.baseUrl}/dsh-computer-use-win/api/session-tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ sessionId: sessionA.id, computerUse: false, browser: true }),
    });
    assert.equal(finalPost.status, 200);
    await host.saveSession(sessionA);
  } finally {
    await host.dispose();
  }

  // === Scenario 8: SessionPersistence reload round-trip ===
  const hostReload = await createFullHost({ toolPreset: 'full' });
  try {
    const prep = await hostReload.reloadSession('sess-a');
    const restoredSession = prep.session;
    const restoredAgent = { id: 'sess-a', session: restoredSession };
    const scope = createScope(hostReload.ctx, restoredAgent);
    restoredAgent.ctx = scope.ctx;
    const unreg = hostReload.registerAgent(restoredAgent);
    await unreg;
    try {
      // After prior real tool execution in the first host, reloading sees priorCuwinUsage=true.
      expectProjView(hostReload.sessionProjections.snapshot(restoredSession).values.wincu, {
        computerUse: false,
        browser: true,
        globalComputerUse: true,
        globalBrowser: true,
        overrideComputerUse: false,
        overrideBrowser: true,
        priorCuwinUsage: true,
      });
      const reloadedAssembly = await hostReload.systemPrompt.assemble({ agent: restoredAgent, scope: restoredAgent });
      assert.equal(reloadedAssembly.tools.filter(t => t.name.startsWith('mcp__wincu__')).length, 23);
      assert.equal(hostTools(hostReload.tools, restoredAgent).filter(t => t.name.startsWith('mcp__wincu__')).length, 23);
    } finally {
      await unreg();
      scope.dispose();
      await prep.dispose?.();
    }
  } finally {
    await hostReload.dispose();
  }

  // === Scenario 5: Lazy global preset + tools.enable with AgentRegistry ===
  await clearRememberedChoice();
  const lazyHost = await createFullHost({ toolPreset: 'lazy' });
  try {
    assert.equal(hostTools(lazyHost.tools).filter(t => t.name.startsWith('mcp__wincu__')).length, 1);
    const { agent: lazyA } = await lazyHost.makeAgent('lazy-a');
    const { agent: lazyB } = await lazyHost.makeAgent('lazy-b');
    const { agent: lazyFT } = await lazyHost.makeAgent('lazy-ft');
    await executeCommand(lazyHost.commandRuntime, lazyA, '/wincu off');
    assert.equal(hostTools(lazyHost.tools, lazyA).filter(t => t.name.startsWith('mcp__wincu__')).length, 0);

    const enabledRes = await lazyHost.executeTool(lazyB, 'tools', { operation: 'enable', names: ['wait', 'health'] });
    assert.notEqual(enabledRes.isError, true);
    await until(() => hostTools(lazyHost.tools).filter(t => t.name.startsWith('mcp__wincu__')).length === 3, 15000, 'lazy tools expanded to 3');
    assert.equal(hostTools(lazyHost.tools, lazyA).filter(t => t.name.startsWith('mcp__wincu__')).length, 0, 'Disabled lazy-a must stay restricted after tools/change');
    assert.equal(hostTools(lazyHost.tools, lazyB).filter(t => t.name.startsWith('mcp__wincu__')).length, 3);

    // Bug #3 regression: (F, T) lazy mode allows tools.enable(['*']) while denying desktop-only explicit names and (F, F) ['*']
    await executeCommand(lazyHost.commandRuntime, lazyFT, '/wincu desktop off');
    const deniedLazyFF = await lazyHost.executeTool(lazyA, 'tools', { operation: 'enable', names: ['*'] });
    assert.equal(deniedLazyFF.isError, true);
    assert.match(JSON.stringify(deniedLazyFF), /WCU_DISABLED_IN_SESSION/);
    const deniedLazyDesktop = await lazyHost.executeTool(lazyFT, 'tools', { operation: 'enable', names: ['launch_app'] });
    assert.equal(deniedLazyDesktop.isError, true);
    assert.match(JSON.stringify(deniedLazyDesktop), /WCU_DISABLED_IN_SESSION/);
    const allowedLazyWildcardFT = await lazyHost.executeTool(lazyFT, 'tools', { operation: 'enable', names: ['*'] });
    assert.notEqual(allowedLazyWildcardFT.isError, true, JSON.stringify(allowedLazyWildcardFT));
    const ftEnabledList = JSON.parse(allowedLazyWildcardFT.content[0].text).enabled;
    assert.equal(ftEnabledList.length, 23);
    assert.equal(ftEnabledList.some(n => n.endsWith('_launch_app') || n.endsWith('_ocr') || n.endsWith('_move_window')), false);
    await until(() => hostTools(lazyHost.tools, lazyFT).filter(t => t.name.startsWith('mcp__wincu__')).length === 23, 15000, 'lazy (F,T) wildcard expanded to 23 browser tools');
    assert.equal(hostTools(lazyHost.tools, lazyA).filter(t => t.name.startsWith('mcp__wincu__')).length, 0, 'Disabled lazy-a must remain at 0 after (F,T) wildcard enable');
  } finally {
    await lazyHost.dispose();
  }

  // === Scenario 9: Legacy 0.1.x compatibility (omits sessionProjections, commands, agents, webServer, systemPrompt.assemble) ===
  async function testLegacySettingsProvider() {
    await clearRememberedChoice();
    const legacyCtx = new Context();
    const legacyWarnings = [];
    legacyCtx.logger.warn = (...a) => legacyWarnings.push(a.join(' '));
    const legacySettingsFile = path.join(root, 'legacy-settings.json');
    await writeFile(legacySettingsFile, JSON.stringify({ 'windows-computer-use': {
      toolPreset: 'custom', enabledTools: ['wait'], showChatControls: false, chatDefault: 'off', chatDefaultSince: 1234,
    } }));
    legacyCtx.provide('systemPrompt', { tools() { return () => {}; }, section() { return () => {}; }, getSectionOrder() { return 0; } });
    legacyCtx.provide('profileContext', { home: root, dir: root, name: 'legacy-m3' });
    const legacyTools = new ToolRuntime(legacyCtx);
    await legacyCtx.plugin(FileSettings, { path: legacySettingsFile, watch: false });
    const adapter = await import(pathToFileURL(path.join(pluginRoot, 'mcp/dsh-plugin.mjs')));
    await legacyCtx.plugin(adapter, {});
    try {
      await until(() => hostTools(legacyTools).filter(t => t.name.startsWith('mcp__wincu__')).length === 1, 30000, 'legacy 1 tool registered');
      const readLegacy = async () => JSON.parse(await readFile(legacySettingsFile, 'utf8'))['windows-computer-use'];
      await until(async () => (await readLegacy()).chatDefaultMigrated === true, 5000, 'legacy new-chat migration');
      const saved = await readLegacy();
      assert.deepEqual([saved.showChatControls, saved.chatDefault, saved.chatDefaultSince], [true, 'on', 0]);
      assert.deepEqual(saved.enabledTools, ['wait']);
      assert.match(hostTools(legacyTools)[0].name, /windows_computer_use_wait$/);
      assert.equal(legacyWarnings.some(w => w.includes('failed to restrict session tools')), false);
    } finally {
      await legacyCtx.fiber.dispose();
    }

    // === Scenario 10: Global (F, T) -> partial browser off -> global (T, T) restores inherited desktop ===
    const globalSwapCtx = new Context();
    if (InvariantRegistry) await globalSwapCtx.plugin(InvariantRegistry);
    await globalSwapCtx.plugin(SessionStore);
    await globalSwapCtx.plugin(SystemPrompt);
    await globalSwapCtx.plugin(ToolRuntime);
    await globalSwapCtx.plugin(SessionProjectionRegistry);
    await globalSwapCtx.plugin(CommandRuntime);
    await globalSwapCtx.plugin(AgentRegistry);
    await globalSwapCtx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
    await globalSwapCtx.plugin(commandsInvariant);
    globalSwapCtx.provide('profileContext', { home: root, dir: root, name: 'm3-global-swap' });
    const swapSettingsFile = path.join(root, 'swap-settings.json');
    await writeFile(swapSettingsFile, JSON.stringify({
      'windows-computer-use': { toolPreset: 'full', computerUseEnabled: false, browserEnabled: true, showChatControls: true },
    }));
    await globalSwapCtx.plugin(FileSettings, { path: swapSettingsFile, watch: false });
    await globalSwapCtx.plugin(adapter, { indicatorEnabled: false, progressOverlayEnabled: false });
    const swapWeb = globalSwapCtx.get('webServer');
    const swapTools = globalSwapCtx.get('tools');
    const swapSessions = globalSwapCtx.get('sessions');
    const registerSwapAgent = await testAgentRegistrar(globalSwapCtx, load);
    const swapProj = globalSwapCtx.get('sessionProjections');
    const swapCmd = globalSwapCtx.get('commands');
    const swapSettings = globalSwapCtx.get('settings');
    try {
      await until(() => Boolean(swapWeb.port), 15000, 'swap WebServer port');
      await until(() => hostTools(swapTools).filter(t => t.name.startsWith('mcp__wincu__')).length === 23, 30000, 'swap initial 23 FT tools');
      const makeSwapAgent = async id => {
        const session = swapSessions.create(id);
        const agent = { id, session };
        const scope = createScope(globalSwapCtx, agent);
        agent.ctx = scope.ctx;
        const unregister = registerSwapAgent(agent);
        await unregister;
        return { agent, session, scope, unregister };
      };
      const sCmd = await makeSwapAgent('swap-cmd');
      const sHttp = await makeSwapAgent('swap-http');
      try {
        const cmdOff = await executeCommand(swapCmd, sCmd.agent, '/wincu browser off');
        assert.equal(cmdOff.result.kind, 'success');
        const httpOff = await fetch(`http://127.0.0.1:${swapWeb.port}/dsh-computer-use-win/api/session-tools`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify({ sessionId: sHttp.session.id, browser: false }),
        });
        assert.equal(httpOff.status, 200);
        await swapSettings.update('windows-computer-use', { toolPreset: 'full', computerUseEnabled: true, browserEnabled: true, showChatControls: true });
        await until(() => hostTools(swapTools).filter(t => t.name.startsWith('mcp__wincu__')).length === 26, 30000, 'swap restored 26 TT tools');
        expectProjView(swapProj.snapshot(sCmd.session).values.wincu, {
          computerUse: true,
          browser: false,
          globalComputerUse: true,
          globalBrowser: true,
          overrideComputerUse: null,
          overrideBrowser: false,
        });
        expectProjView(swapProj.snapshot(sHttp.session).values.wincu, {
          computerUse: true,
          browser: false,
          globalComputerUse: true,
          globalBrowser: true,
          overrideComputerUse: null,
          overrideBrowser: false,
        });
        assert.equal(hostTools(swapTools, sCmd.agent).filter(t => t.name.startsWith('mcp__wincu__')).length, 26);
        assert.equal(hostTools(swapTools, sHttp.agent).filter(t => t.name.startsWith('mcp__wincu__')).length, 26);

        // Turning the chat switch off in settings pauses every conversation's
        // own choice: each follows the settings and /wincu goes away. The
        // choices stay recorded and apply again when the switch comes back.
        await swapSettings.update('windows-computer-use', { toolPreset: 'full', computerUseEnabled: true, browserEnabled: true, showChatControls: false });
        await until(() => swapProj.snapshot(sCmd.session).values.wincu.browser === true, 15000, 'paused choice follows the settings');
        expectProjView(swapProj.snapshot(sCmd.session).values.wincu, {
          computerUse: true,
          browser: true,
          globalComputerUse: true,
          globalBrowser: true,
          overrideComputerUse: null,
          overrideBrowser: false,
        });
        const pausedGet = await (await fetch(`http://127.0.0.1:${swapWeb.port}/dsh-computer-use-win/api/session-tools?sessionId=${encodeURIComponent(sHttp.session.id)}`, { headers: { 'x-wcu-request': '1' } })).json();
        assert.deepEqual([pausedGet.browser, pausedGet.overrideBrowser, pausedGet.paused], [true, false, true], 'The page reads the paused choice and that it is paused');
        const pausedCmd = await Promise.resolve().then(() => executeCommand(swapCmd, sCmd.agent, '/wincu browser on')).then(r => r, error => ({ error }));
        assert.notEqual(pausedCmd?.result?.kind, 'success', '/wincu is not registered while the chat switch is off');
        assert.equal(swapProj.snapshot(sCmd.session).values.wincu.overrideBrowser, false, 'A refused command records nothing');
        await swapSettings.update('windows-computer-use', { toolPreset: 'full', computerUseEnabled: true, browserEnabled: true, showChatControls: true });
        await until(() => swapProj.snapshot(sCmd.session).values.wincu.browser === false, 15000, 'the recorded choice applies again');
        const resumedStatus = await executeCommand(swapCmd, sCmd.agent, '/wincu');
        assert.equal(resumedStatus.result.kind, 'success', '/wincu is back with the chat switch');
        assert.match(resumedStatus.result.text, statusRe(true, false));
      } finally {
        await sCmd.unregister(); sCmd.scope.dispose();
        await sHttp.unregister(); sHttp.scope.dispose();
      }
    } finally {
      await globalSwapCtx.fiber.dispose();
    }

  }
  if (FileSettings) await testLegacySettingsProvider();

  // The legacy code runtime and the modern PTC executor both publish a per-session SDK.
  if (WorkerThreadCodeRuntime || ptc) {
    await clearRememberedChoice();
    const codeHost = await createFullHost({ toolPreset: 'full' }, { toolMode: 'code' });
    try {
      const postUnregFT = await fetch(`${codeHost.baseUrl}/dsh-computer-use-win/api/session-tools`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ sessionId: 'code-unreg-ft', computerUse: false, browser: true }),
      });
      assert.equal(postUnregFT.status, 200);
      const sessFT = await codeHost.createSession('code-unreg-ft');
      const unregFT = { id: 'code-unreg-ft', session: sessFT };
      const scopeFT = createScope(codeHost.ctx, unregFT);
      unregFT.ctx = scopeFT.ctx;
      try {
        const turn1FT = await codeHost.assemblePrompt(unregFT);
        const sdk1FT = turn1FT.sections.find(s => s.name === 'tools:sdk')?.text ?? '';
        assert.ok(sdk1FT.length > 0, 'Deployment code mode turn-1 tools:sdk must be populated');
        assert.doesNotMatch(sdk1FT, /windows_computer_use_launch_app/);
        assert.doesNotMatch(sdk1FT, /windows_computer_use_ocr/);
        assert.doesNotMatch(sdk1FT, /windows_computer_use_move_window/);
        assert.match(sdk1FT, /windows_computer_use_click/);
        assert.doesNotMatch(sdk1FT, /nativeWindowHandle/);
      } finally {
        scopeFT.dispose();
      }

      const postUnregFF = await fetch(`${codeHost.baseUrl}/dsh-computer-use-win/api/session-tools`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ sessionId: 'code-unreg-ff', computerUse: false, browser: false }),
      });
      assert.equal(postUnregFF.status, 200);
      const sessFF = await codeHost.createSession('code-unreg-ff');
      const unregFF = { id: 'code-unreg-ff', session: sessFF };
      const scopeFF = createScope(codeHost.ctx, unregFF);
      unregFF.ctx = scopeFF.ctx;
      try {
        const turn1FF = await codeHost.assemblePrompt(unregFF);
        const sdk1FF = turn1FF.sections.find(s => s.name === 'tools:sdk')?.text ?? '';
        assert.ok(sdk1FF.length > 0, 'Deployment code mode turn-1 (F,F) tools:sdk header must exist');
        assert.doesNotMatch(sdk1FF, /windows_computer_use_/);
      } finally {
        scopeFF.dispose();
      }
    } finally {
      await codeHost.dispose();
    }
  }

  // === Scenario 12: Bug #1 (/wincu toggle, desktop toggle, browser toggle on fresh & reloaded sessions) ===
  await clearRememberedChoice();
  const {
    foldWincuSessionEvents,
    formatSessionToolsStatus,
    chatControlsDisabledText,
  } = await import(pathToFileURL(path.join(pluginRoot, 'mcp/session-tools.mjs')));
  // Dual-read regression guarantee: verify canonical new status outputs alongside legacy protocol fixtures
  {
    const canonicalEn = formatSessionToolsStatus({ computerUse: false, browser: true }, { computerUseEnabled: true, browserEnabled: true, showChatControls: true }, 'en-US');
    const canonicalEnPaused = formatSessionToolsStatus({ computerUse: true, browser: true }, { computerUseEnabled: true, browserEnabled: true, showChatControls: false }, 'en-US');
    const canonicalZhPaused = formatSessionToolsStatus({ computerUse: false, browser: true }, { computerUseEnabled: true, browserEnabled: true, showChatControls: false }, 'zh-CN');
    assert.equal(canonicalEn, 'Session capabilities — Desktop control: OFF, Browser control: ON.');
    assert.equal(canonicalEnPaused, 'Session capabilities — Desktop control: ON, Browser control: ON. This chat uses the global settings.');
    assert.equal(canonicalZhPaused, '本对话：桌面操控 关 · 浏览器操控 开。本对话沿用全局设置');
    assert.match(canonicalEn, statusRe(false, true));
    assert.match(canonicalEnPaused, pausedStatusRe);
    assert.match(canonicalZhPaused, pausedStatusRe);
    assert.match(chatControlsDisabledText('en-US'), disabledToggleRe);
    assert.match(chatControlsDisabledText('zh-CN'), disabledToggleRe);

    const legacyFixtures = [
      { text: 'Session capabilities — Desktop Computer Use: OFF, Browser Use: ON.', desktop: false, browser: true, paused: false },
      { text: 'Session capabilities — Desktop Computer Use: ON, Browser Use: ON. Per-chat switches are off in settings, so this chat follows the settings.', desktop: true, browser: true, paused: true },
      { text: '本对话：桌面操控 关 · 浏览器操控 开。设置里没打开“对话开关”，本对话按设置执行', desktop: false, browser: true, paused: true },
    ];
    for (const fx of legacyFixtures) {
      assert.match(fx.text, dualReadStatusRe(fx.desktop, fx.browser), `Legacy fixture must still match dual-read status pattern: ${fx.text}`);
      assert.equal(dualReadPausedRe.test(fx.text), fx.paused, `Legacy paused fixture must still match dual-read paused pattern: ${fx.text}`);
    }
    assert.deepEqual(
      foldWincuSessionEvents([
        { type: 'command/run', data: { commandId: 'legacy-1', name: 'wincu', args: ' {"computerUse":false,"browser":true}' } },
        { type: 'command/done', data: { commandId: 'legacy-1', kind: 'success', text: legacyFixtures[0].text } },
        { type: 'command/run', data: { commandId: 'new-2', name: 'wincu', args: ' {"computerUse":true,"browser":true}' } },
        { type: 'command/done', data: { commandId: 'new-2', kind: 'success', text: canonicalEnPaused } },
      ], { computerUseEnabled: true, browserEnabled: true, showChatControls: true }),
      { computerUse: true, browser: true },
      'Mixed legacy and canonical command/done status rows replay cleanly',
    );
  }
  const toggleSeedHost = await createFullHost({ toolPreset: 'full' });
  try {
    // Fresh session /wincu toggle flips ONCE (T,T) -> (F,F) -> (T,T)
    const { agent: freshTogAgent, session: freshTogSess } = await toggleSeedHost.makeAgent('sess-fresh-toggle');
    const { agent: partialTogAgent, session: partialTogSess } = await toggleSeedHost.makeAgent('sess-partial-toggle');
    const { agent: seedReloadOff } = await toggleSeedHost.makeAgent('sess-reload-toggle');
    const { agent: seedReloadFT } = await toggleSeedHost.makeAgent('sess-reload-dtoggle');
    const tog1 = await executeCommand(toggleSeedHost.commandRuntime, freshTogAgent, '/wincu toggle');
    assert.equal(tog1.result.kind, 'success');
    assert.match(tog1.result.text, statusRe(false, false));
    expectProjView(toggleSeedHost.sessionProjections.snapshot(freshTogSess).values.wincu, {
      computerUse: false, browser: false, globalComputerUse: true, globalBrowser: true, overrideComputerUse: false, overrideBrowser: false,
    });
    assert.deepEqual(foldWincuSessionEvents(eventsOf(freshTogSess)), { computerUse: false, browser: false });
    const getFresh1 = await (await fetch(`${toggleSeedHost.baseUrl}/dsh-computer-use-win/api/session-tools?sessionId=${encodeURIComponent(freshTogSess.id)}`, { headers: { 'x-wcu-request': '1' } })).json();
    assert.equal(getFresh1.computerUse, false);
    assert.equal(getFresh1.browser, false);
    assert.equal(hostTools(toggleSeedHost.tools, freshTogAgent).filter(t => t.name.startsWith('mcp__wincu__')).length, 0);

    const tog2 = await executeCommand(toggleSeedHost.commandRuntime, freshTogAgent, '/wincu toggle');
    assert.equal(tog2.result.kind, 'success');
    assert.match(tog2.result.text, statusRe(true, true));
    assert.equal(hostTools(toggleSeedHost.tools, freshTogAgent).filter(t => t.name.startsWith('mcp__wincu__')).length, 26);

    // Fresh session /wincu desktop toggle & /wincu browser toggle
    const dt1 = await executeCommand(toggleSeedHost.commandRuntime, partialTogAgent, '/wincu desktop toggle');
    assert.match(dt1.result.text, statusRe(false, true));
    assert.equal(hostTools(toggleSeedHost.tools, partialTogAgent).filter(t => t.name.startsWith('mcp__wincu__')).length, 23);
    const bt1 = await executeCommand(toggleSeedHost.commandRuntime, partialTogAgent, '/wincu browser toggle');
    assert.match(bt1.result.text, statusRe(false, false));
    assert.equal(hostTools(toggleSeedHost.tools, partialTogAgent).filter(t => t.name.startsWith('mcp__wincu__')).length, 0);

    // Seed two sessions for reload-before-first-cache toggle test
    await executeCommand(toggleSeedHost.commandRuntime, seedReloadOff, '/wincu off');
    await executeCommand(toggleSeedHost.commandRuntime, seedReloadFT, '/wincu desktop off');
    await toggleSeedHost.saveSession(seedReloadOff.session);
    await toggleSeedHost.saveSession(seedReloadFT.session);
  } finally {
    await toggleSeedHost.dispose();
  }

  const toggleReloadHost = await createFullHost({ toolPreset: 'full' });
  try {
    const prepAll = await toggleReloadHost.reloadSession('sess-reload-toggle');
    const reloadAgent = { id: 'sess-reload-toggle', session: prepAll.session };
    const reloadScope = createScope(toggleReloadHost.ctx, reloadAgent);
    reloadAgent.ctx = reloadScope.ctx;
    const unregReload = toggleReloadHost.registerAgent(reloadAgent);
    await unregReload;
    try {
      // Immediately run /wincu toggle BEFORE any HTTP call or assemble touches sessionOverrides
      const rTog = await executeCommand(toggleReloadHost.commandRuntime, reloadAgent, '/wincu toggle');
      assert.equal(rTog.result.kind, 'success');
      assert.match(rTog.result.text, statusRe(true, true));
      expectProjView(toggleReloadHost.sessionProjections.snapshot(prepAll.session).values.wincu, {
        computerUse: true, browser: true, globalComputerUse: true, globalBrowser: true, overrideComputerUse: true, overrideBrowser: true,
      });
      assert.deepEqual(foldWincuSessionEvents(eventsOf(prepAll.session)), { computerUse: true, browser: true });
      const getReloaded = await (await fetch(`${toggleReloadHost.baseUrl}/dsh-computer-use-win/api/session-tools?sessionId=${encodeURIComponent(prepAll.session.id)}`, { headers: { 'x-wcu-request': '1' } })).json();
      assert.equal(getReloaded.computerUse, true);
      assert.equal(getReloaded.browser, true);
      assert.equal(hostTools(toggleReloadHost.tools, reloadAgent).filter(t => t.name.startsWith('mcp__wincu__')).length, 26);
    } finally {
      await unregReload(); reloadScope.dispose(); await prepAll.dispose?.();
    }

    const prepFT = await toggleReloadHost.reloadSession('sess-reload-dtoggle');
    const reloadFtAgent = { id: 'sess-reload-dtoggle', session: prepFT.session };
    const reloadFtScope = createScope(toggleReloadHost.ctx, reloadFtAgent);
    reloadFtAgent.ctx = reloadFtScope.ctx;
    const unregReloadFt = toggleReloadHost.registerAgent(reloadFtAgent);
    await unregReloadFt;
    try {
      const rDt = await executeCommand(toggleReloadHost.commandRuntime, reloadFtAgent, '/wincu desktop toggle');
      assert.equal(rDt.result.kind, 'success');
      assert.match(rDt.result.text, statusRe(true, true));
      assert.equal(hostTools(toggleReloadHost.tools, reloadFtAgent).filter(t => t.name.startsWith('mcp__wincu__')).length, 26);
    } finally {
      await unregReloadFt(); reloadFtScope.dispose(); await prepFT.dispose?.();
    }
  } finally {
    await toggleReloadHost.dispose();
  }

  // === Scenario 13 & 14: Bug #2 (agent/created & agent/disposed lifecycle) & Bug #4 (concurrent POST race) ===
  await clearRememberedChoice();
  const advHost = await createFullHost({ toolPreset: 'full' });
  try {
    // Pre-create independent sessions before per-session mutations so each sub-scenario starts from (T,T).
    const sessRepFF = await advHost.createSession('sess-replace-ff');
    const sessRepFT = await advHost.createSession('sess-replace-ft');
    const { agent: raceAgent, session: raceSession } = await advHost.makeAgent('sess-post-race');
    const { session: partialRaceSess } = await advHost.makeAgent('sess-post-partial-race');
    const { agent: fastAgent, session: fastSess } = await advHost.makeAgent('sess-fast-sync');
    const { agent: mix2Agent, session: mix2Sess } = await advHost.makeAgent('sess-mixed-2way');
    const { agent: mix3Agent, session: mix3Sess } = await advHost.makeAgent('sess-mixed-3way');
    const { agent: mix3bAgent, session: mix3bSess } = await advHost.makeAgent('sess-mixed-3way-interleaved');
    // Bug #2: agent replacement on restricted (F,F) and (F,T) sessions restricts BEFORE system-prompt/assemble and disposes on agent/disposed
    const agentFF1 = { id: 'sess-replace-ff', session: sessRepFF };
    const scopeFF1 = createScope(advHost.ctx, agentFF1);
    agentFF1.ctx = scopeFF1.ctx;
    const unregFF1 = advHost.registerAgent(agentFF1);
    await unregFF1;
    await executeCommand(advHost.commandRuntime, agentFF1, '/wincu off');
    assert.equal(hostTools(advHost.tools, agentFF1).filter(t => t.name.startsWith('mcp__wincu__')).length, 0);
    await unregFF1();
    scopeFF1.dispose();

    const agentFF2 = { id: 'sess-replace-ff', session: sessRepFF };
    const scopeFF2 = createScope(advHost.ctx, agentFF2);
    agentFF2.ctx = scopeFF2.ctx;
    const unregFF2 = advHost.registerAgent(agentFF2);
    await unregFF2;
    // Must be restricted on agent/created, BEFORE systemPrompt.assemble runs!
    await until(() => hostTools(advHost.tools, agentFF2).filter(t => t.name.startsWith('mcp__wincu__')).length === 0, 5000, 'Recreated (F,F) agent restricted before assemble');
    await unregFF2();
    // agent/disposed must dispose agentRestrictions entry, lifting restriction on scopeFF2 before scopeFF2.dispose()
    await until(() => hostTools(advHost.tools, agentFF2).filter(t => t.name.startsWith('mcp__wincu__')).length === 26, 5000, 'agent/disposed lifts (F,F) restriction');
    scopeFF2.dispose();

    const agentFT1 = { id: 'sess-replace-ft', session: sessRepFT };
    const scopeFT1 = createScope(advHost.ctx, agentFT1);
    agentFT1.ctx = scopeFT1.ctx;
    const unregFT1 = advHost.registerAgent(agentFT1);
    await unregFT1;
    await executeCommand(advHost.commandRuntime, agentFT1, '/wincu desktop off');
    await until(() => hostTools(advHost.tools, agentFT1).filter(t => t.name.startsWith('mcp__wincu__')).length === 23, 5000, 'Initial (F,T) agent restricted');
    await unregFT1();
    scopeFT1.dispose();

    const agentFT2 = { id: 'sess-replace-ft', session: sessRepFT };
    const scopeFT2 = createScope(advHost.ctx, agentFT2);
    agentFT2.ctx = scopeFT2.ctx;
    const unregFT2 = advHost.registerAgent(agentFT2);
    await unregFT2;
    await until(() => hostTools(advHost.tools, agentFT2).filter(t => t.name.startsWith('mcp__wincu__')).length === 23, 5000, 'Recreated (F,T) agent restricted before assemble');
    const ftImmediateTools = hostTools(advHost.tools, agentFT2).filter(t => t.name.startsWith('mcp__wincu__'));
    assert.equal(ftImmediateTools.length, 23, 'Recreated (F,T) agent must hide desktop-only tools before assemble');
    assert.equal(ftImmediateTools.some(t => t.name.endsWith('_launch_app') || t.name.endsWith('_ocr') || t.name.endsWith('_move_window')), false);
    await unregFT2();
    await until(() => hostTools(advHost.tools, agentFT2).filter(t => t.name.startsWith('mcp__wincu__')).length === 26, 5000, 'agent/disposed lifts (F,T) restriction');
    scopeFT2.dispose();

    // Bug #4: concurrent POST /api/session-tools with delayed async session.append()
    const origAppend = raceSession.append.bind(raceSession);
    let appendCallIdx = 0;
    raceSession.append = async (type, data) => {
      if (type === 'command/run' && data?.name === 'wincu') {
        appendCallIdx += 1;
        const delayMs = appendCallIdx === 1 ? 80 : 5;
        await new Promise(r => setTimeout(r, delayMs));
      }
      return origAppend(type, data);
    };
    const postOverride = (session, fields) => fetch(`${advHost.baseUrl}/dsh-computer-use-win/api/session-tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ sessionId: session.id, ...fields }),
    });
    const raceSessionFirst = postOverride(raceSession, { computerUse: false, browser: true });
    await until(() => appendCallIdx > 0, 5000, 'first POST reached session append');
    const [raceRes1, raceRes2] = await Promise.all([raceSessionFirst, postOverride(raceSession, { computerUse: true, browser: true })]);
    assert.equal(raceRes1.status, 200);
    assert.equal(raceRes2.status, 200);
    const raceBody1 = await raceRes1.json();
    const raceBody2 = await raceRes2.json();
    assert.deepEqual({ cu: raceBody1.computerUse, br: raceBody1.browser }, { cu: false, br: true }, 'First POST must return its own committed state (F, T)');
    assert.deepEqual({ cu: raceBody2.computerUse, br: raceBody2.browser }, { cu: true, br: true }, 'Second POST must return its own committed state (T, T)');
    const wincuRunEvents = eventsOf(raceSession).filter(e => e.type === 'command/run' && e.data?.name === 'wincu');
    const wincuDoneEvents = eventsOf(raceSession).filter(e => e.type === 'command/done' && String(e.data?.commandId || '').startsWith('wcu-http-'));
    assert.equal(wincuRunEvents.length, 2);
    assert.deepEqual(JSON.parse(wincuRunEvents[0].data.args.trim()), { computerUse: false, browser: true });
    assert.deepEqual(JSON.parse(wincuRunEvents[1].data.args.trim()), { computerUse: true, browser: true });
    assert.match(wincuDoneEvents[0].data.text, statusRe(false, true));
    assert.match(wincuDoneEvents[1].data.text, statusRe(true, true));
    assert.deepEqual(foldWincuSessionEvents(eventsOf(raceSession)), { computerUse: true, browser: true });
    expectProjView(advHost.sessionProjections.snapshot(raceSession).values.wincu, {
      computerUse: true, browser: true, globalComputerUse: true, globalBrowser: true, overrideComputerUse: true, overrideBrowser: true,
    });
    const getAfterRace = await (await fetch(`${advHost.baseUrl}/dsh-computer-use-win/api/session-tools?sessionId=${encodeURIComponent(raceSession.id)}`, { headers: { 'x-wcu-request': '1' } })).json();
    assert.equal(getAfterRace.computerUse, true);
    assert.equal(getAfterRace.browser, true);
    assert.equal(hostTools(advHost.tools, raceAgent).filter(t => t.name.startsWith('mcp__wincu__')).length, 26);

    // Concurrent partial patches merge in serialized order
    const origPartialAppend = partialRaceSess.append.bind(partialRaceSess);
    let pCall = 0;
    partialRaceSess.append = async (type, data) => {
      if (type === 'command/run' && data?.name === 'wincu') {
        pCall += 1;
        await new Promise(r => setTimeout(r, pCall === 1 ? 60 : 5));
      }
      return origPartialAppend(type, data);
    };
    const partialRaceSessFirst = postOverride(partialRaceSess, { computerUse: false });
    await until(() => pCall > 0, 5000, 'first POST reached session append');
    const [pRes1, pRes2] = await Promise.all([partialRaceSessFirst, postOverride(partialRaceSess, { browser: false })]);
    const pBody1 = await pRes1.json();
    const pBody2 = await pRes2.json();
    assert.deepEqual({ cu: pBody1.computerUse, br: pBody1.browser }, { cu: false, br: true });
    assert.deepEqual({ cu: pBody2.computerUse, br: pBody2.browser }, { cu: false, br: false });
    assert.deepEqual(foldWincuSessionEvents(eventsOf(partialRaceSess)), { computerUse: false, browser: false });

    // Scenario 15: Mixed POST /api/session-tools + concurrent /wincu toggle (2-way & 3-way) + fast-path check
    const fastRes = await executeCommand(advHost.commandRuntime, fastAgent, '/wincu toggle');
    assert.equal(fastRes.result.kind, 'success');
    assert.equal(eventsOf(fastSess).filter(e => e.type === 'command/run' && e.data?.name === 'wincu').length, 1, 'Fast /wincu toggle appends only 1 command/run');
    assert.equal(eventsOf(fastSess).some(e => String(e.data?.commandId || '').startsWith('wcu-http-')), false, 'Fast /wincu toggle must not append reconciliation wcu-http-* event');

    const yieldToMicrotasks = () => new Promise(r => setImmediate(r));

    // 15a: 2-way race: slow POST #1 (F, F) + concurrent /wincu toggle -> (T, T)
    const origMix2Append = mix2Sess.append.bind(mix2Sess);
    let mix2Post1Entered = false;
    let releaseMix2Post1;
    const mix2Post1Gate = new Promise(r => { releaseMix2Post1 = r; });
    mix2Sess.append = async (type, data) => {
      if (type === 'command/run' && String(data?.commandId || '').startsWith('wcu-http-') && !mix2Post1Entered) {
        mix2Post1Entered = true;
        await mix2Post1Gate;
      }
      return origMix2Append(type, data);
    };
    let mix2Post, mix2CmdPromise;
    try {
      mix2Post = fetch(`${advHost.baseUrl}/dsh-computer-use-win/api/session-tools`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ sessionId: mix2Sess.id, computerUse: false, browser: false }),
      });
      await until(() => mix2Post1Entered, 5000, '15a POST #1 entered append');
      const slashBefore15a = advHost.wincuSlashEnqueued();
      mix2CmdPromise = executeCommand(advHost.commandRuntime, mix2Agent, '/wincu toggle');
      await until(() => advHost.wincuSlashEnqueued() > slashBefore15a, 5000, '15a /wincu toggle enqueued');
    } finally {
      releaseMix2Post1();
      mix2Sess.append = origMix2Append;
    }
    const [mix2PostRes, mix2CmdRes] = await Promise.all([mix2Post, mix2CmdPromise]);
    assert.equal(mix2PostRes.status, 200);
    const mix2PostBody = await mix2PostRes.json();
    assert.deepEqual({ cu: mix2PostBody.computerUse, br: mix2PostBody.browser }, { cu: false, br: false });
    assert.equal(mix2CmdRes.result.kind, 'success');
    assert.match(mix2CmdRes.result.text, statusRe(true, true));
    const mix2Get = await (await fetch(`${advHost.baseUrl}/dsh-computer-use-win/api/session-tools?sessionId=${encodeURIComponent(mix2Sess.id)}`, { headers: { 'x-wcu-request': '1' } })).json();
    assert.deepEqual({ cu: mix2Get.computerUse, br: mix2Get.browser }, { cu: true, br: true });
    assert.deepEqual(foldWincuSessionEvents(eventsOf(mix2Sess)), { computerUse: true, browser: true });
    expectProjView(advHost.sessionProjections.snapshot(mix2Sess).values.wincu, {
      computerUse: true, browser: true, globalComputerUse: true, globalBrowser: true, overrideComputerUse: true, overrideBrowser: true,
    });
    assert.equal(hostTools(advHost.tools, mix2Agent).filter(t => t.name.startsWith('mcp__wincu__')).length, 26);

    // 15b: 3-way race: slow POST #1 (F) + POST #2 (browser: false -> F,F matching open /wincu toggle!) + /wincu toggle
    const origMix3Append = mix3Sess.append.bind(mix3Sess);
    let mix3HttpAppends = 0;
    let releaseMix3Post1;
    const mix3Post1Gate = new Promise(r => { releaseMix3Post1 = r; });
    mix3Sess.append = async (type, data) => {
      if (type === 'command/run' && String(data?.commandId || '').startsWith('wcu-http-')) {
        const saved = await origMix3Append(type, data);
        mix3HttpAppends += 1;
        if (mix3HttpAppends === 1) await mix3Post1Gate;
        return saved;
      }
      return origMix3Append(type, data);
    };
    let mix3Post1, mix3Post2, mix3CmdPromise;
    try {
      mix3Post1 = fetch(`${advHost.baseUrl}/dsh-computer-use-win/api/session-tools`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ sessionId: mix3Sess.id, computerUse: false }),
      });
      await until(() => mix3HttpAppends >= 1, 5000, '15b POST #1 entered append');
      const postBodiesBefore15b = advHost.sessionToolsPostBodyDone();
      mix3Post2 = fetch(`${advHost.baseUrl}/dsh-computer-use-win/api/session-tools`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ sessionId: mix3Sess.id, browser: false }),
      });
      await until(() => advHost.sessionToolsPostBodyDone() > postBodiesBefore15b, 5000, '15b POST #2 body received');
      await yieldToMicrotasks();
      const slashBefore15b = advHost.wincuSlashEnqueued();
      mix3CmdPromise = executeCommand(advHost.commandRuntime, mix3Agent, '/wincu toggle');
      await until(() => advHost.wincuSlashEnqueued() > slashBefore15b, 5000, '15b /wincu toggle enqueued');
    } finally {
      releaseMix3Post1();
      mix3Sess.append = origMix3Append;
    }
    const [mix3P1Res, mix3P2Res, mix3CmdRes] = await Promise.all([mix3Post1, mix3Post2, mix3CmdPromise]);
    assert.equal(mix3P1Res.status, 200);
    assert.equal(mix3P2Res.status, 200);
    const mix3P1Body = await mix3P1Res.json();
    const mix3P2Body = await mix3P2Res.json();
    assert.deepEqual({ cu: mix3P1Body.computerUse, br: mix3P1Body.browser }, { cu: false, br: true });
    assert.deepEqual({ cu: mix3P2Body.computerUse, br: mix3P2Body.browser }, { cu: false, br: false });
    assert.match(mix3CmdRes.result.text, statusRe(true, true));
    const mix3Get = await (await fetch(`${advHost.baseUrl}/dsh-computer-use-win/api/session-tools?sessionId=${encodeURIComponent(mix3Sess.id)}`, { headers: { 'x-wcu-request': '1' } })).json();
    assert.deepEqual({ cu: mix3Get.computerUse, br: mix3Get.browser }, { cu: true, br: true });
    assert.deepEqual(foldWincuSessionEvents(eventsOf(mix3Sess)), { computerUse: true, browser: true });
    expectProjView(advHost.sessionProjections.snapshot(mix3Sess).values.wincu, {
      computerUse: true, browser: true, globalComputerUse: true, globalBrowser: true, overrideComputerUse: true, overrideBrowser: true,
    });
    assert.equal(hostTools(advHost.tools, mix3Agent).filter(t => t.name.startsWith('mcp__wincu__')).length, 26);

    // 15c: 3-way partial race: POST #1 (cu:false) + /wincu desktop toggle + POST #2 (browser:false)
    const origMix3bAppend = mix3bSess.append.bind(mix3bSess);
    let mix3bHttpAppends = 0;
    let releaseMix3bPost1;
    const mix3bPost1Gate = new Promise(r => { releaseMix3bPost1 = r; });
    mix3bSess.append = async (type, data) => {
      if (type === 'command/run' && String(data?.commandId || '').startsWith('wcu-http-')) {
        mix3bHttpAppends += 1;
        if (mix3bHttpAppends === 1) await mix3bPost1Gate;
      }
      return origMix3bAppend(type, data);
    };
    let m3bP1, m3bCmd, m3bP2;
    try {
      m3bP1 = fetch(`${advHost.baseUrl}/dsh-computer-use-win/api/session-tools`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ sessionId: mix3bSess.id, computerUse: false }),
      });
      await until(() => mix3bHttpAppends >= 1, 5000, '15c POST #1 entered append');
      const slashBefore15c = advHost.wincuSlashEnqueued();
      m3bCmd = executeCommand(advHost.commandRuntime, mix3bAgent, '/wincu desktop toggle');
      await until(() => advHost.wincuSlashEnqueued() > slashBefore15c, 5000, '15c /wincu desktop toggle enqueued');
      const postBodiesBefore15c = advHost.sessionToolsPostBodyDone();
      m3bP2 = fetch(`${advHost.baseUrl}/dsh-computer-use-win/api/session-tools`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ sessionId: mix3bSess.id, browser: false }),
      });
      await until(() => advHost.sessionToolsPostBodyDone() > postBodiesBefore15c, 5000, '15c POST #2 body received');
      await yieldToMicrotasks();
    } finally {
      releaseMix3bPost1();
      mix3bSess.append = origMix3bAppend;
    }
    const [m3bP1Res, m3bCmdRes, m3bP2Res] = await Promise.all([m3bP1, m3bCmd, m3bP2]);
    assert.equal(m3bP1Res.status, 200);
    assert.equal(m3bP2Res.status, 200);
    assert.match(m3bCmdRes.result.text, statusRe(true, true));
    const m3bP2Body = await m3bP2Res.json();
    assert.deepEqual({ cu: m3bP2Body.computerUse, br: m3bP2Body.browser }, { cu: true, br: false });
    const m3bGet = await (await fetch(`${advHost.baseUrl}/dsh-computer-use-win/api/session-tools?sessionId=${encodeURIComponent(mix3bSess.id)}`, { headers: { 'x-wcu-request': '1' } })).json();
    assert.deepEqual({ cu: m3bGet.computerUse, br: m3bGet.browser }, { cu: true, br: false });
    assert.deepEqual(foldWincuSessionEvents(eventsOf(mix3bSess)), { computerUse: true, browser: false });
    expectProjView(advHost.sessionProjections.snapshot(mix3bSess).values.wincu, {
      computerUse: true, browser: false, globalComputerUse: true, globalBrowser: true, overrideComputerUse: true, overrideBrowser: false,
    });
  } finally {
    await advHost.dispose();
  }

  // === Scenario 16: chat switch off in settings (the default) ===
  const pausedHost = await createFullHost({ toolPreset: 'full', showChatControls: false });
  try {
    const { agent: pausedAgent, session: pausedSess } = await pausedHost.makeAgent('sess-paused');
    const pausedStatusCmd = await executeCommand(pausedHost.commandRuntime, pausedAgent, '/wincu');
    assert.equal(pausedStatusCmd.result.kind, 'success', '/wincu status works while per-chat switches follow global settings');
    assert.match(pausedStatusCmd.result.text, statusRe(true, true));
    assert.match(pausedStatusCmd.result.text, pausedStatusRe);
    const refused = await Promise.resolve().then(() => executeCommand(pausedHost.commandRuntime, pausedAgent, '/wincu off')).then(r => r, error => ({ error }));
    assert.notEqual(refused?.result?.kind, 'success', '/wincu toggle is refused while the chat switch is off');
    if (refused?.result?.text) assert.match(refused.result.text, disabledToggleRe);
    const pausedPost = await fetch(`${pausedHost.baseUrl}/dsh-computer-use-win/api/session-tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ sessionId: pausedSess.id, computerUse: false, browser: false }),
    });
    assert.equal(pausedPost.status, 200);
    const pausedDoneEvent = eventsOf(pausedSess).findLast(e => e.type === 'command/done' && String(e.data?.commandId || '').startsWith('wcu-http-'));
    assert.ok(pausedDoneEvent?.data?.text, 'Paused HTTP POST records canonical command/done status text');
    assert.match(pausedDoneEvent.data.text, statusRe(true, true));
    assert.match(pausedDoneEvent.data.text, pausedStatusRe);
    const pausedBody = await pausedPost.json();
    assert.deepEqual([pausedBody.computerUse, pausedBody.browser, pausedBody.overrideComputerUse, pausedBody.overrideBrowser, pausedBody.paused], [true, true, false, false, true],
      'A choice made while paused is recorded but the conversation follows the settings');
    expectProjView(pausedHost.sessionProjections.snapshot(pausedSess).values.wincu, {
      computerUse: true, browser: true, globalComputerUse: true, globalBrowser: true, overrideComputerUse: false, overrideBrowser: false,
    });
    assert.equal(hostTools(pausedHost.tools, pausedAgent).filter(t => t.name.startsWith('mcp__wincu__')).length, 26, 'Paused choices restrict no tools');
    const pausedAssembly = await pausedHost.systemPrompt.assemble({ agent: pausedAgent, scope: pausedAgent });
    assert.equal(pausedAssembly.tools.filter(t => t.name.startsWith('mcp__wincu__')).length, 26);
    const pausedRun = await pausedHost.executeTool(pausedAgent, 'wait', { milliseconds: 1 });
    assert.notEqual(pausedRun.isError, true, JSON.stringify(pausedRun));
  } finally {
    await pausedHost.dispose();
  }

  // === Scenario 17: new chats start with control off (#116) ===
  // Default off counts from chatDefaultSince: a chat created before keeps
  // control, a new one has no wincu tools until it is turned on, and a
  // subagent follows the chat that started it.
  {
    const since = Date.now();
    const offHost = await createFullHost({ toolPreset: 'full', chatDefault: 'off', chatDefaultSince: since });
    try {
      const wincuCount = agent => hostTools(offHost.tools, agent).filter(t => t.name.startsWith('mcp__wincu__')).length;
      const view = async id => (await fetch(`${offHost.baseUrl}/dsh-computer-use-win/api/session-tools?sessionId=${encodeURIComponent(id)}`, { headers: { 'x-wcu-request': '1' } })).json();
      const post = async (id, body) => (await fetch(`${offHost.baseUrl}/dsh-computer-use-win/api/session-tools`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-wcu-request': '1' }, body: JSON.stringify({ sessionId: id, ...body }),
      })).json();
      const { agent: olderAgent } = await offHost.makeAgent('sess-older', { meta: { createdAt: since - 60000 } });
      const { agent: newAgent, session: newSess } = await offHost.makeAgent('sess-new');
      assert.ok(newSess.header.createdAt >= since, 'the fixture chat is newer than the choice');
      assert.equal(wincuCount(olderAgent), 26, 'A chat from before Default off keeps control');
      assert.equal(wincuCount(newAgent), 0, 'A new chat starts without the wincu tools');
      const newAssembly = await offHost.systemPrompt.assemble({ agent: newAgent, scope: newAgent });
      assert.equal(newAssembly.tools.filter(t => t.name.startsWith('mcp__wincu__')).length, 0);
      assert.equal(newAssembly.sections.some(sec => sec?.name === 'mcp:wincu'), false, 'and without the wincu instructions');
      const refused = await offHost.executeTool(newAgent, 'wait', { milliseconds: 1 });
      assert.equal(refused.isError, true, 'a call from a chat that is off is refused');
      assert.deepEqual(await view('sess-new').then(v => [v.computerUse, v.browser, v.overrideComputerUse, v.defaultComputerUse, v.defaultBrowser]), [false, false, null, false, false]);
      assert.deepEqual(await view('sess-older').then(v => [v.computerUse, v.defaultComputerUse]), [true, true]);
      await executeCommand(offHost.commandRuntime, olderAgent, '/wincu toggle');
      assert.equal(wincuCount(olderAgent), 0);
      const olderView = offHost.sessionProjections.snapshot(olderAgent.session).values.wincu;
      assert.equal(olderView.overrideComputerUse, false, 'the recorded toggle agrees with the live older chat');
      await offHost.saveSession(olderAgent.session);
      // A subagent of the new chat follows it.
      const { agent: childAgent } = await offHost.makeAgent('sess-new-child', { meta: { parentSession: 'sess-new', origin: 'subagent', delegationDepth: 1 } });
      assert.equal(wincuCount(childAgent), 0, 'A subagent of a chat that is off has no wincu tools');
      // Turned on in the chat (the switch beside the message box).
      const on = await post('sess-new', { computerUse: true, browser: true });
      assert.deepEqual([on.computerUse, on.browser, on.overrideComputerUse, on.defaultComputerUse], [true, true, true, false]);
      assert.equal(wincuCount(newAgent), 26, 'Turned on, the chat gets the tools');
      assert.equal(wincuCount(childAgent), 26, 'and so does its subagent');
      // A real fork copies the parent's command history at its branch point.
      const fork = await offHost.forkSession(newSess, 'sess-fork');
      assert.equal((await view(fork.id)).computerUse, true);
      const ran = await offHost.executeTool(childAgent, 'wait', { milliseconds: 1 });
      assert.notEqual(ran.isError, true, JSON.stringify(ran));
      // Switched off in the chat: its subagents lose control too, which
      // before 0.6.6 they kept (they had no choice of their own).
      await post('sess-new', { computerUse: false, browser: false });
      assert.equal(wincuCount(childAgent), 0, 'Switching a chat off covers its subagents');
      assert.equal((await view(fork.id)).computerUse, true, 'the copied explicit choice belongs to the fork');
      // A choice made in the subagent's own chat still wins.
      await post('sess-new-child', { computerUse: true });
      assert.equal(wincuCount(childAgent) > 0, true);
      // /wincu toggle starts from what the chat has now, its default included.
      const { agent: toggleAgent } = await offHost.makeAgent('sess-toggle');
      const toggled = await executeCommand(offHost.commandRuntime, toggleAgent, '/wincu toggle');
      assert.equal(toggled?.result?.kind ?? toggled?.kind, 'success', JSON.stringify(toggled));
      assert.equal(wincuCount(toggleAgent), 26, 'toggle turns a chat that started off on');
      await offHost.saveSession(toggleAgent.session);
    } finally {
      await offHost.dispose();
    }
    const reopened = await createFullHost({ toolPreset: 'full', chatDefault: 'on' });
    try {
      for (const [id, expected] of [['sess-older', false], ['sess-toggle', true]]) {
        const restored = await reopened.reloadSession(id);
        try {
          const view = reopened.sessionProjections.snapshot(restored.session).values.wincu;
          assert.deepEqual([view.overrideComputerUse, view.overrideBrowser], [expected, expected],
            'the saved choice survives a restart and a change of default');
        } finally { await restored.dispose?.(); }
      }
    } finally { await reopened.dispose(); }
    // Default off without a moment (set outside the settings page): every
    // chat without a choice of its own starts off.
    const allOffHost = await createFullHost({ toolPreset: 'full', chatDefault: 'off' });
    try {
      const { agent: oldAgent } = await allOffHost.makeAgent('sess-any', { meta: { createdAt: 1 } });
      assert.equal(hostTools(allOffHost.tools, oldAgent).filter(t => t.name.startsWith('mcp__wincu__')).length, 0);
    } finally {
      await allOffHost.dispose();
    }
  }

  // === Scenario 18: Default remember last top-level choice across new chats & restarts (no extra switch) ===
  {
    await clearRememberedChoice();
    const remHost = await createFullHost({ toolPreset: 'full' });
    try {
      const wincuCount = agent => hostTools(remHost.tools, agent).filter(t => t.name.startsWith('mcp__wincu__')).length;
      const view = async id => (await fetch(`${remHost.baseUrl}/dsh-computer-use-win/api/session-tools?sessionId=${encodeURIComponent(id)}`, { headers: { 'x-wcu-request': '1' } })).json();
      const post = async (id, body) => (await fetch(`${remHost.baseUrl}/dsh-computer-use-win/api/session-tools`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-wcu-request': '1' }, body: JSON.stringify({ sessionId: id, ...body }),
      })).json();

      // 18a. Fresh install starts ON; turning chat1 OFF leaves already-open chatOld ON, while new chat2 starts OFF.
      const { agent: chat1 } = await remHost.makeAgent('rem-chat-1');
      const { agent: chatOld } = await remHost.makeAgent('rem-chat-old');
      assert.equal(wincuCount(chat1), 26);
      assert.equal(wincuCount(chatOld), 26);
      await post('rem-chat-1', { controlEnabled: false });
      assert.equal(wincuCount(chat1), 0);
      assert.equal(wincuCount(chatOld), 26, 'Already-open chat must stay isolated after another chat toggles OFF');

      const { agent: chat2 } = await remHost.makeAgent('rem-chat-2');
      assert.equal(wincuCount(chat2), 0, 'New chat must inherit remembered OFF choice');
      const v2 = await view('rem-chat-2');
      assert.deepEqual([v2.enabled, v2.defaultControlEnabled, v2.savedWincuDesktop, v2.savedWincuBrowser], [false, false, true, true]);

      // 18b. R9 P0-3 & P0-1: partial disable/engine commands on remembered OFF chat stay OFF (no privilege escalation),
      //      and /wincu on -> /wincu toggle can turn OFF cleanly!
      const { agent: chatOffPartial } = await remHost.makeAgent('rem-chat-off-partial');
      const { agent: chatToggleCycle } = await remHost.makeAgent('rem-chat-toggle-cycle');
      assert.equal(wincuCount(chatOffPartial), 0);
      await executeCommand(remHost.commandRuntime, chatOffPartial, '/wincu desktop off');
      assert.equal(wincuCount(chatOffPartial), 0, 'R9 P0-3: /wincu desktop off on remembered OFF must stay OFF (0 tools)');
      await post('rem-chat-off-partial', { desktopEngine: 'official' });
      assert.equal(wincuCount(chatOffPartial), 0, 'R9 P0-3: engine-only POST on remembered OFF must stay OFF');
      await remHost.saveSession(chat2.session);

      // R9 P0-1 & R10-2: /wincu on -> /wincu desktop off (23 tools) -> /wincu toggle (0 tools) on remembered OFF chat!
      assert.equal(wincuCount(chatToggleCycle), 0);
      await executeCommand(remHost.commandRuntime, chatToggleCycle, '/wincu on');
      assert.equal(wincuCount(chatToggleCycle), 26);
      await executeCommand(remHost.commandRuntime, chatToggleCycle, '/wincu desktop off');
      assert.equal(wincuCount(chatToggleCycle), 23, 'R10-2: /wincu desktop off after /wincu on on remembered OFF must keep Browser-only (23 tools), not kill all');
      await executeCommand(remHost.commandRuntime, chatToggleCycle, '/wincu toggle');
      assert.equal(wincuCount(chatToggleCycle), 0, 'R9 P0-1: /wincu toggle after /wincu on must disable tools');

      // Re-enabling in chat2 via /wincu updates remembered choice to ON for chat3.
      await executeCommand(remHost.commandRuntime, chat2, '/wincu {"controlEnabled":true}');
      assert.equal(wincuCount(chat2), 26);
      const { agent: chat3 } = await remHost.makeAgent('rem-chat-3');
      assert.equal(wincuCount(chat3), 26, 'New chat must inherit remembered ON choice');

      // 18c. Browser-only -> remembered for chat4 (kept untouched for restart test!); turning master OFF in chat3 remembers OFF + Browser-only for chat5;
      //      re-enabling chat5 via /wincu toggle restores Browser-only (23 tools), NOT Desktop+Browser (26).
      await post('rem-chat-3', { computerUse: false, browser: true, controlEnabled: true });
      const { agent: chat4 } = await remHost.makeAgent('rem-chat-4');
      assert.equal(wincuCount(chat4), 23, 'New chat inherits remembered Browser-only');
      const v4 = await view('rem-chat-4');
      assert.deepEqual([v4.enabled, v4.wincuDesktop, v4.browser, v4.defaultComputerUse, v4.defaultBrowser], [true, false, true, false, true]);
      await executeCommand(remHost.commandRuntime, chat4, '/wincu status');
      await remHost.saveSession(chat4.session);
      await post('rem-chat-3', { controlEnabled: false });

      const { agent: chat5 } = await remHost.makeAgent('rem-chat-5');
      const { agent: chat5UntouchedOff } = await remHost.makeAgent('rem-chat-5-untouched-off');
      await executeCommand(remHost.commandRuntime, chat5UntouchedOff, '/wincu status');
      await remHost.saveSession(chat5UntouchedOff.session);
      assert.equal(wincuCount(chat5), 0, 'New chat inherits remembered master OFF');
      const v5Off = await view('rem-chat-5');
      assert.deepEqual([v5Off.enabled, v5Off.defaultControlEnabled, v5Off.savedWincuDesktop, v5Off.savedWincuBrowser], [false, false, false, true]);
      const tog5 = await executeCommand(remHost.commandRuntime, chat5, '/wincu toggle');
      assert.equal(tog5.result.kind, 'success');
      assert.equal(wincuCount(chat5), 23, '/wincu toggle on remembered OFF+Browser-only restores Browser-only (23 tools)');
      await remHost.saveSession(chat5.session);

      // 18d. Subagent toggling OFF & unregistered sessionId HTTP POST must NEVER overwrite remembered top-level choice.
      const { agent: sub5 } = await remHost.makeAgent('rem-sub-5', { meta: { parentSession: 'rem-chat-5', origin: 'subagent', delegationDepth: 1 } });
      assert.equal(wincuCount(sub5), 23);
      await post('rem-sub-5', { controlEnabled: false });
      assert.equal(wincuCount(sub5), 0);
      await post('rem-unknown-unregistered-subagent', { controlEnabled: false });
      const { agent: chat6 } = await remHost.makeAgent('rem-chat-6');
      assert.equal(wincuCount(chat6), 23, 'Subagent toggle & unknown-session POST must not overwrite remembered top-level choice');

      // 18e. Official engine choice (with savedWincuDesktop=false!) is remembered & preserved on engine-only updates.
      remHost.ctx.provide('cuaEnabled', true);
      await executeCommand(remHost.commandRuntime, chat6, '/wincu {"desktopEngine":"official","controlEnabled":true}');
      const { agent: chat7 } = await remHost.makeAgent('rem-chat-7');
      const v7 = await view('rem-chat-7');
      assert.deepEqual([v7.enabled, v7.desktopEngine, v7.defaultDesktopEngine, v7.officialDesktop, v7.wincuDesktop, v7.browser], [true, 'official', 'official', true, false, false]);
      assert.equal(wincuCount(chat7), 0, 'New chat inheriting DSH Official exposes 0 CUWin tools');
      // R9 P0-3 & R10-1: engine-only command on remembered Official + savedWincuDesktop=false stays ON,
      // while explicit /wincu off on another Official+desktop=false chat MUST disable Official cleanly!
      const { agent: chat7Off } = await remHost.makeAgent('rem-chat-7-off');
      await executeCommand(remHost.commandRuntime, chat7, '/wincu engine official');
      const v7After = await view('rem-chat-7');
      assert.equal(v7After.officialDesktop, true, 'R9 P0-3: /wincu engine official on remembered Official+desktop=false stays ON');
      await executeCommand(remHost.commandRuntime, chat7Off, '/wincu off');
      const v7OffAfter = await view('rem-chat-7-off');
      assert.equal(v7OffAfter.officialDesktop, false, 'R10-1: /wincu off on remembered Official+desktop=false must disable Official');
      assert.equal(v7OffAfter.enabled, false);
      // Restore Official ON in chat7 so Scenario 18f tests Official persistence across restart
      await executeCommand(remHost.commandRuntime, chat7, '/wincu {"desktopEngine":"official","controlEnabled":true}');
    } finally {
      await remHost.dispose();
    }

    // 18f. Restart host: new chats remember DSH Official from disk, ancient chats keep ON,
    //      saved chat5 replays Browser-only, AND untouched inherited chats (chat4 Browser-only,
    //      chat5UntouchedOff OFF) preserve their pinned birth baseline even after updatedAt advanced (R9 P0-2)!
    const remRestarted = await createFullHost({ toolPreset: 'full' });
    try {
      remRestarted.ctx.provide('cuaEnabled', true);
      const wincuCount = agent => hostTools(remRestarted.tools, agent).filter(t => t.name.startsWith('mcp__wincu__')).length;
      const view = async id => (await fetch(`${remRestarted.baseUrl}/dsh-computer-use-win/api/session-tools?sessionId=${encodeURIComponent(id)}`, { headers: { 'x-wcu-request': '1' } })).json();
      const { agent: chat8 } = await remRestarted.makeAgent('rem-chat-8');
      const v8 = await view('rem-chat-8');
      assert.deepEqual([v8.enabled, v8.desktopEngine, v8.defaultDesktopEngine, v8.officialDesktop], [true, 'official', 'official', true]);
      assert.equal(wincuCount(chat8), 0);

      const { agent: ancient } = await remRestarted.makeAgent('rem-chat-ancient', { meta: { createdAt: 1 } });
      assert.equal(wincuCount(ancient), 26, 'Older chat created before remembered choice keeps its original default');

      // R9 P0-2: untouched inherited-OFF chat5UntouchedOff & inherited-Browser-only chat4 survive later choices + restart!
      const restoredOff = await remRestarted.reloadSession('rem-chat-5-untouched-off');
      try {
        const vOffReload = await view('rem-chat-5-untouched-off');
        assert.equal(vOffReload.enabled, false, 'R9 P0-2: untouched inherited-OFF chat must stay OFF after restart even when lastChoice later changed');
        assert.equal(vOffReload.wincuDesktop, false);
        assert.equal(vOffReload.browser, false);
      } finally {
        await restoredOff.dispose?.();
      }
      const restored4 = await remRestarted.reloadSession('rem-chat-4');
      try {
        const v4Reload = await view('rem-chat-4');
        assert.deepEqual([v4Reload.enabled, v4Reload.wincuDesktop, v4Reload.browser], [true, false, true], 'R9 P0-2: untouched inherited Browser-only chat preserves its birth baseline across restart');
      } finally {
        await restored4.dispose?.();
      }

      const restored5 = await remRestarted.reloadSession('rem-chat-5');
      try {
        const snap5 = remRestarted.sessionProjections.snapshot(restored5.session).values.wincu;
        assert.deepEqual([snap5.wincuDesktop, snap5.browser], [false, true], 'Materialized Browser-only choice on chat5 survives restart even after lastChoice changed to Official');
      } finally {
        await restored5.dispose?.();
      }
    } finally {
      await remRestarted.dispose();
    }

    // 18g. R9 P0-2: switching to stricter Always off (chatDefault='off') must NEVER re-enable a previously pinned OFF chat!
    const stricterHost = await createFullHost({ toolPreset: 'full', chatDefault: 'off', chatDefaultSince: Date.now() + 60000 });
    try {
      const restoredOffUnderAlwaysOff = await stricterHost.reloadSession('rem-chat-5-untouched-off');
      try {
        const vStrict = await (await fetch(`${stricterHost.baseUrl}/dsh-computer-use-win/api/session-tools?sessionId=rem-chat-5-untouched-off`, { headers: { 'x-wcu-request': '1' } })).json();
        assert.equal(vStrict.enabled, false, 'R9 P0-2: switching to Always off must never flip a pinned OFF chat back ON');
      } finally {
        await restoredOffUnderAlwaysOff.dispose?.();
      }
    } finally {
      await stricterHost.dispose();
    }
  }

  // === Scenario 19: Issue #254 (DSH 0.3 PTC/Native same-layer + inherited CUA isolation & host-runtime bridge resolution) ===
  let issue254Verified = false;
  {
    await clearRememberedChoice();
    const probeHost = await createFullHost({ toolPreset: 'lazy' });
    const isModern03 = typeof probeHost.tools.setRoot === 'function' && typeof probeHost.tools.names === 'function';
    const isLegacy02 = !isModern03 && typeof probeHost.tools.schemas === 'function';
    await probeHost.dispose();
    if (require('@deepseek-ai/dsh-tools/package.json').version.startsWith('0.4.')) {
      assert.ok(isModern03 && ptc, 'DSH 0.4 must exercise PTC and official CUA isolation');
    }

    if (isModern03 && ptc) {
      // 0.4 renders each signature as tools.cua, older PTC hosts use cua inside a block.
      const officialCuaSignature = /^\s*(?:tools\.)?cua:/m;
      let lastPtcBindingKeys = [];
      const livePtcRuntime = {
        language: 'typescript',
        programFormat: 'function-body',
        resolve(spec) { return { ...spec, timeoutMs: 30000 }; },
        async run(spec) {
          const functions = spec.bindings?.[0]?.functions ?? {};
          lastPtcBindingKeys = Object.keys(functions);
          const req = JSON.parse(spec.program);
          if (req.inspectKeys) {
            return { output: [{ type: 'text', text: JSON.stringify(lastPtcBindingKeys.sort()) }] };
          }
          if (!Object.hasOwn(functions, req.call)) {
            return { output: [], error: { kind: 'runtime', message: `BINDING_MISSING:${req.call}` } };
          }
          const value = await functions[req.call](req.args ?? {});
          return { output: [{ type: 'text', text: JSON.stringify(value) }] };
        },
      };
      const makeSyntheticCua = (name, onCall) => ({
        name,
        description: `Synthetic official ${name}`,
        parameters: { type: 'object', properties: { method: { type: 'string' } } },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
        async execute(args) { onCall?.(name, args); return { ok: true, tool: name }; },
      });

      // 19a. PTC mode (lazy preset): same-layer cua + inherited cua_get_api_reference + dual sessions + reverse switch + stale step + real run_code
      const ptcHost = await createFullHost({ toolPreset: 'lazy' }, { toolMode: 'code', ptcRuntime: livePtcRuntime });
      const cuaCalls = [];
      const cuaToolA = makeSyntheticCua('cua', (n, a) => cuaCalls.push({ agent: 'A', n, a }));
      const cuaToolB = makeSyntheticCua('cua', (n, a) => cuaCalls.push({ agent: 'B', n, a }));
      const inheritedCuaTool = makeSyntheticCua('cua_get_api_reference', (n, a) => cuaCalls.push({ agent: 'global', n, a }));
      const sameLayerScopes = [];
      try {
        ptcHost.ctx.provide('cuaEnabled', true);
        ptcHost.ctx.provide('workingDirectory', { ensure: async () => root });
        const regMethod = typeof ptcHost.tools.getRegistration === 'function' ? 'getRegistration' : 'registered';
        assert.notEqual(Object.getPrototypeOf(ptcHost.tools).visible, ptcHost.tools.visible, 'Wrapper must be instance-level, never mutating prototype');
        const removeInheritedCua = ptcHost.tools.register(inheritedCuaTool);
        const { agent: agentA } = await ptcHost.makeAgent('ptc-254-a');
        const { agent: agentB } = await ptcHost.makeAgent('ptc-254-b');
        const { agent: agentPlain } = await ptcHost.makeAgent('ptc-254-plain');
        await ptcHost.ctx.inject(['tools', 'systemPrompt'], base => {
          for (const [ag, tool] of [[agentA, cuaToolA], [agentB, cuaToolB]]) {
            const sc = createScope(base, ag);
            sc.ctx.tools.register(tool);
            sc.ctx.systemPrompt.section({ name: 'computer-use:dsh-cua', order: 3000, text: 'Official DSH CUA guidance.' });
            sameLayerScopes.push(sc);
          }
        });
        await executeCommand(ptcHost.commandRuntime, agentB, '/wincu engine official');

        // Doctor in PTC mode must report real registeredTools (1 in lazy preset), not 0 from getAll()=[run_code].
        const docRes = await fetch(`${ptcHost.baseUrl}/dsh-computer-use-win/api/doctor?force=1`, { headers: { 'x-wcu-request': '1' } });
        assert.equal(docRes.status, 200);
        const docBody = await docRes.json();
        const docL1 = docBody.layers.find(l => l.id === 'desktop_backend');
        assert.equal(docL1.facts.bridgeState, 'connected');
        assert.equal(docL1.facts.registeredTools, 1);
        assert.match(docL1.detail, /按需加载|on demand/);
        await checkScopedDoctor(ptcHost, agentA, () => [...ptcHost.tools.visible(agentA).keys()], 1);
        const officialCheck = await executeCommand(ptcHost.commandRuntime, agentB, '/wincu doctor');
        assert.match(officialCheck.result.text, /DSH 官方|DSH Official/);
        assert.equal(docL1.facts.bridgeStartupErrorCode, undefined);

        const runPtcCode = async (agent, toolStep, id, payload) => (await ptcHost.tools.execute({
          calls: [{ id, name: 'run_code', arguments: JSON.stringify({ code: JSON.stringify(payload), description: id }) }],
          agent, toolStep, signal: new AbortController().signal,
        })).results[0].result;

        // Session A (wincu): same-layer cua & inherited cua_get_api_reference hidden from SDK/registered/visible/run_code; lazy CUWin entry present.
        const stepA1 = ToolStep.capture(ptcHost.tools, agentA);
        const asmA1 = await ptcHost.systemPrompt.assemble({ agent: agentA, scope: agentA, toolStep: stepA1 });
        const sdkA1 = asmA1.sections.find(s => s.name === 'tools:sdk')?.text ?? '';
        assert.match(sdkA1, /mcp__wincu__windows_computer_use_tools:/, 'CUWin lazy entry must appear in PTC tools:sdk');
        assert.doesNotMatch(sdkA1, officialCuaSignature, 'Same-layer official cua must be hidden from PTC tools:sdk when CUWin is active');
        assert.doesNotMatch(sdkA1, /cua_get_api_reference:/, 'Inherited official CUA must be hidden from PTC tools:sdk when CUWin is active');
        assert.equal(ptcHost.tools[regMethod]('cua', agentA), undefined);
        assert.equal(ptcHost.tools.visible(agentA).has('cua'), false);
        assert.equal(ptcHost.tools.names(agentA).known.has('cua'), true, 'names().known must remain intact for toolOrder');
        assert.equal(asmA1.sections.some(s => s.name === 'computer-use:dsh-cua'), false, 'Official CUA prompt section must be stripped');
        assert.equal(asmA1.sections.some(s => s.name === 'mcp:wincu'), true);

        const runAKeys = await runPtcCode(agentA, stepA1, 'rc-a-keys', { inspectKeys: true });
        assert.notEqual(runAKeys.isError, true, JSON.stringify(runAKeys));
        const keysA = JSON.parse(runAKeys.content.map(b => b.text ?? '').join(''));
        assert.equal(keysA.includes('cua'), false, 'run_code bindings for CUWin session must not bind cua');
        assert.equal(keysA.includes('cua_get_api_reference'), false);
        assert.equal(keysA.includes('mcp__wincu__windows_computer_use_tools'), true);

        const runAWincu = await runPtcCode(agentA, stepA1, 'rc-a-wincu', { call: 'mcp__wincu__windows_computer_use_tools', args: { operation: 'list' } });
        assert.notEqual(runAWincu.isError, true, JSON.stringify(runAWincu));

        // Session B (official): same-layer cua & inherited cua_get_api_reference visible, CUWin hidden, exact definition identity preserved.
        const stepB1 = ToolStep.capture(ptcHost.tools, agentB);
        const asmB1 = await ptcHost.systemPrompt.assemble({ agent: agentB, scope: agentB, toolStep: stepB1 });
        const sdkB1 = asmB1.sections.find(s => s.name === 'tools:sdk')?.text ?? '';
        assert.match(sdkB1, officialCuaSignature, 'Official session must expose cua in PTC tools:sdk');
        assert.match(sdkB1, /cua_get_api_reference:/);
        assert.doesNotMatch(sdkB1, /mcp__wincu__/);
        assert.equal(ptcHost.tools[regMethod]('cua', agentB), cuaToolB, 'Official session must preserve exact tool definition identity');
        assert.equal(asmB1.sections.some(s => s.name === 'computer-use:dsh-cua'), true, 'Official CUA prompt section must be kept');
        assert.equal(asmB1.sections.some(s => s.name === 'mcp:wincu'), false);

        const runBCua = await runPtcCode(agentB, stepB1, 'rc-b-cua', { call: 'cua', args: { method: 'getCapabilities' } });
        assert.notEqual(runBCua.isError, true, JSON.stringify(runBCua));
        assert.equal(cuaCalls.length, 1);

        // Stale stepB1 after switching Session B to CUWin: old step SDK stays pinned, registered('cua') is undefined, and executing cua on stale step is blocked!
        await executeCommand(ptcHost.commandRuntime, agentB, '/wincu engine wincu');
        const staleAsmB = await ptcHost.systemPrompt.assemble({ agent: agentB, scope: agentB, toolStep: stepB1 });
        const staleSdkB = staleAsmB.sections.find(s => s.name === 'tools:sdk')?.text ?? '';
        assert.match(staleSdkB, officialCuaSignature, 'Old pinned ToolStep cache must not be mutated retroactively');
        assert.equal(ptcHost.tools[regMethod]('cua', agentB), undefined);
        assert.equal(ptcHost.tools.names(agentB).known.has('cua'), true);
        const staleExecB = await runPtcCode(agentB, stepB1, 'rc-b-stale', { call: 'cua', args: { method: 'getCapabilities' } });
        assert.equal(staleExecB.isError, true, 'Stale step cua call after switch to CUWin must fail');
        assert.equal(cuaCalls.length, 1, 'Synthetic cua must not have executed after switch to CUWin');

        // Fresh step on Session B immediately reflects CUWin!
        const stepB2 = ToolStep.capture(ptcHost.tools, agentB);
        const asmB2 = await ptcHost.systemPrompt.assemble({ agent: agentB, scope: agentB, toolStep: stepB2 });
        const sdkB2 = asmB2.sections.find(s => s.name === 'tools:sdk')?.text ?? '';
        assert.doesNotMatch(sdkB2, officialCuaSignature);
        assert.match(sdkB2, /mcp__wincu__windows_computer_use_tools:/);

        // Reverse switch Session A: wincu -> official -> off -> wincu
        await executeCommand(ptcHost.commandRuntime, agentA, '/wincu engine official');
        const asmAOffl = await ptcHost.assemblePrompt(agentA);
        assert.match(asmAOffl.sections.find(s => s.name === 'tools:sdk')?.text ?? '', officialCuaSignature);
        assert.equal(asmAOffl.sections.some(s => s.name === 'computer-use:dsh-cua'), true);

        await executeCommand(ptcHost.commandRuntime, agentA, '/wincu off');
        const asmAOff = await ptcHost.assemblePrompt(agentA);
        const sdkAOff = asmAOff.sections.find(s => s.name === 'tools:sdk')?.text ?? '';
        assert.doesNotMatch(sdkAOff, officialCuaSignature);
        assert.doesNotMatch(sdkAOff, /mcp__wincu__/);
        assert.equal(asmAOff.sections.some(s => s.name === 'computer-use:dsh-cua'), false);
        assert.equal(asmAOff.sections.some(s => s.name === 'mcp:wincu'), false);

        // Non-agent scopes (undefined, preset {}), non-CUA agent map identity preserved without copying
        const rawUnscoped = Object.getPrototypeOf(ptcHost.tools).visible.call(ptcHost.tools, undefined);
        assert.equal(ptcHost.tools.visible(undefined).has('cua_get_api_reference'), rawUnscoped.has('cua_get_api_reference'));
        assert.equal(ptcHost.tools.visible({}).has('cua_get_api_reference'), true, 'Non-agent preset {} scope must never be filtered');
        // Agent without cua (only inherited denied via restrict) hits no-CUA fast path; verify non-CUA lookup returns exact tool.
        assert.ok(ptcHost.tools.visible(agentPlain) instanceof Map);

        removeInheritedCua();
      } finally {
        for (const sc of sameLayerScopes) { try { await sc.dispose(); } catch {} }
        await ptcHost.dispose();
      }

      // 19b. Native mode same-layer cua_run_code + repeated load/unload + outer wrapper stale-closure neutralization + non-configurable atomic rollback
      await clearRememberedChoice();
      const native254Host = await createFullHost({ toolPreset: 'lazy' }, { toolMode: 'native' });
      const nativeScopes = [];
      try {
        native254Host.ctx.provide('cuaEnabled', true);
        const regMethod = typeof native254Host.tools.getRegistration === 'function' ? 'getRegistration' : 'registered';
        const { agent: natA } = await native254Host.makeAgent('nat-254-a');
        const { agent: natB } = await native254Host.makeAgent('nat-254-b');
        const cuaRunA = makeSyntheticCua('cua_run_code');
        const cuaRunB = makeSyntheticCua('cua_run_code');
        await native254Host.ctx.inject(['tools', 'systemPrompt'], base => {
          for (const [ag, tool] of [[natA, cuaRunA], [natB, cuaRunB]]) {
            const sc = createScope(base, ag);
            sc.ctx.tools.register(tool);
            sc.ctx.systemPrompt.section({ name: 'computer-use:dsh-cua', order: 3000, text: 'Program CUA guidance.' });
            nativeScopes.push(sc);
          }
        });
        await executeCommand(native254Host.commandRuntime, natB, '/wincu engine official');
        const stepNatA = ToolStep.capture(native254Host.tools, natA);
        const asmNatA = await native254Host.systemPrompt.assemble({ agent: natA, scope: natA, toolStep: stepNatA });
        assert.equal(asmNatA.tools.some(t => t.name === 'cua_run_code'), false, 'Native mode CUWin session must hide same-layer cua_run_code');
        assert.equal(asmNatA.tools.some(t => t.name === 'mcp__wincu__windows_computer_use_tools'), true);
        assert.equal(stepNatA.declares(native254Host.tools.get('mcp__wincu__windows_computer_use_tools', natA)), true);
        assert.equal(asmNatA.sections.some(s => s.name === 'computer-use:dsh-cua'), false);

        const stepNatB = ToolStep.capture(native254Host.tools, natB);
        const asmNatB = await native254Host.systemPrompt.assemble({ agent: natB, scope: natB, toolStep: stepNatB });
        assert.equal(asmNatB.tools.some(t => t.name === 'cua_run_code'), true, 'Native mode official session must expose cua_run_code');
        assert.equal(stepNatB.declares(cuaRunB), true, 'ToolStep must preserve exact cua_run_code definition identity');
        assert.equal(asmNatB.sections.some(s => s.name === 'computer-use:dsh-cua'), true);

        // Repeated load/unload + outer wrapper stale-closure neutralization
        await native254Host.adapterFork.dispose();
        assert.equal(Object.getOwnPropertyDescriptor(native254Host.tools, 'visible'), undefined);
        assert.equal(Object.getOwnPropertyDescriptor(native254Host.tools, regMethod), undefined);
        const secondFork = native254Host.ctx.plugin(native254Host.adapter, { indicatorEnabled: false, progressOverlayEnabled: false, toolPreset: 'lazy', showChatControls: true });
        await secondFork;
        const innerWrappedVisible = Object.getOwnPropertyDescriptor(native254Host.tools, 'visible')?.value;
        assert.equal(typeof innerWrappedVisible, 'function');
        const outerWrapper = function outerVisible(scope) { return innerWrappedVisible.call(this, scope); };
        Object.defineProperty(native254Host.tools, 'visible', { configurable: true, writable: true, value: outerWrapper });
        try {
          await secondFork.dispose();
          assert.equal(Object.getOwnPropertyDescriptor(native254Host.tools, 'visible')?.value, outerWrapper, 'Unloading must not clobber an outer wrapper');
          assert.equal(native254Host.tools.visible(natA).has('cua_run_code'), true, 'Stale inner closure held by outer wrapper must pass through after unload');
        } finally {
          delete native254Host.tools.visible;
        }
      } finally {
        for (const sc of nativeScopes) { try { await sc.dispose(); } catch {} }
        await native254Host.dispose();
      }

      // Atomic rollback: non-configurable second property prevents half-install of visible.
      const lockedHost = await createFullHost({ toolPreset: 'lazy' }, {
        toolMode: 'native',
        beforePlugin: ({ tools: t }) => {
          const regMethod = typeof t.getRegistration === 'function' ? 'getRegistration' : 'registered';
          // A frozen data property would prevent Cordis from proxying the method on read.
          const original = t[regMethod];
          Object.defineProperty(t, regMethod, {
            configurable: false,
            get: () => original,
          });
        },
      });
      try {
        assert.equal(Object.getOwnPropertyDescriptor(lockedHost.tools, 'visible'), undefined,
          'Non-configurable second property must leave visible unwrapped (zero half-install)');
      } finally {
        await lockedHost.dispose();
      }

      // 19c. Mixed profile shadow (stale 0.2.2-rc.5 throwing cordis 4.2 error) vs trusted host installation bridge
      await clearRememberedChoice();
      const shadowRoot = await mkdtemp(path.join(root, 'shadow-plugin-longdir-'));
      try {
        for (const entry of ['mcp', 'scripts', 'extension', 'extension-host', 'package.json', 'docs']) {
          await cp(path.join(pluginRoot, entry), path.join(shadowRoot, entry), { recursive: true });
        }
        const shadowPeers = path.join(shadowRoot, 'node_modules', '@deepseek-ai');
        await mkdir(shadowPeers, { recursive: true });
        for (const name of ['schemastery', 'cosmokit']) {
          await symlink(path.dirname(require.resolve('@deepseek-ai/' + name + '/package.json')), path.join(shadowPeers, name), 'junction');
        }
        const staleBridgeDir = path.join(shadowPeers, 'dsh-mcp-client');
        await mkdir(path.join(staleBridgeDir, 'lib'), { recursive: true });
        await writeFile(path.join(staleBridgeDir, 'package.json'), JSON.stringify({
          name: '@deepseek-ai/dsh-mcp-client', version: '0.2.2-rc.5', type: 'module', main: 'lib/index.js',
          exports: { '.': './lib/index.js', './package.json': './package.json' },
          peerDependencies: { '@deepseek-ai/dsh-tools': '0.2.2-rc.5' },
        }));
        await writeFile(path.join(staleBridgeDir, 'lib', 'index.js'),
          `export const name='mcp-client'; export const inject=['tools']; export async function apply(){ throw new Error('cannot get property "root" without inject'); }\n`);

        const realHostBridgePkg = require.resolve('@deepseek-ai/dsh-mcp-client/package.json');
        const realHostBridgeDir = path.dirname(realHostBridgePkg);
        const realHostBridgeVer = JSON.parse(await readFile(realHostBridgePkg, 'utf8')).version;
        const realHostDeclarer = require.resolve('@deepseek-ai/dsh/package.json');
        let declarerInput = realHostDeclarer;
        if (process.platform === 'win32') {
          const shortDec = execFileSync('cmd.exe', ['/d', '/c', `for %I in ("${realHostDeclarer}") do @echo %~sI`], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true }).trim();
          if (shortDec && !shortDec.includes('"')) declarerInput = shortDec;
        }

        // Recovery with trusted host installation entry (including 8.3 declarer path): bypasses stale 0.2.2-rc.5 shadow and starts real bridge!
        const recoveredHost = await createFullHost({ toolPreset: 'lazy' }, {
          toolMode: 'code',
          customPluginRoot: shadowRoot,
          pluginPackages: {
            resolution: {
              entries: [{
                name: '@deepseek-ai/dsh-mcp-client',
                scope: 'installation',
                version: realHostBridgeVer,
                declarer: declarerInput,
                packageDir: realHostBridgeDir,
              }],
            },
          },
        });
        try {
          const docOk = await (await fetch(`${recoveredHost.baseUrl}/dsh-computer-use-win/api/doctor?force=1`, { headers: { 'x-wcu-request': '1' } })).json();
          const l1Ok = docOk.layers.find(l => l.id === 'desktop_backend');
          assert.equal(l1Ok.facts.bridgeState, 'connected');
          assert.equal(l1Ok.facts.registeredTools, 1);
          assert.equal(l1Ok.facts.bridgeStartupErrorCode, undefined);
        } finally {
          await recoveredHost.dispose();
        }

        // Failure without trusted host entry: stays on selected bridge (no silent second bridge), reports controlled BRIDGE_HOST_ABI_MISMATCH!
        const brokenHost = await createFullHost({ toolPreset: 'lazy' }, {
          toolMode: 'code',
          customPluginRoot: shadowRoot,
          waitForTools: false,
        });
        try {
          const docFail = await (await fetch(`${brokenHost.baseUrl}/dsh-computer-use-win/api/doctor?force=1`, { headers: { 'x-wcu-request': '1' } })).json();
          const l1Fail = docFail.layers.find(l => l.id === 'desktop_backend');
          assert.equal(l1Fail.status, 'error');
          assert.equal(l1Fail.facts.registeredTools, 0);
          assert.equal(l1Fail.facts.bridgeStartupErrorCode, 'BRIDGE_HOST_ABI_MISMATCH');
          assert.match(l1Fail.detail, /BRIDGE_HOST_ABI_MISMATCH/);
          assert.equal(l1Fail.detail.includes(shadowRoot), false, 'Diagnostic detail must never leak local paths');
        } finally {
          await brokenHost.dispose();
        }
      } finally {
        await rm(shadowRoot, { recursive: true, force: true });
      }
      issue254Verified = true;
    } else if (isLegacy02) {
      // 19d. DSH 0.1/0.2: restrict only denies existing official CUA names without throwing on unknown names.
      const legacy254Host = await createFullHost({ toolPreset: 'lazy' });
      try {
        const { agent: legA } = await legacy254Host.makeAgent('leg-254-a');
        assert.equal(hostTools(legacy254Host.tools, legA).some(t => t.name.startsWith('mcp__wincu__')), true);
      } finally {
        await legacy254Host.dispose();
      }
      issue254Verified = true;
    }
  }

  console.log(JSON.stringify({
    passed: true,
    defaultInheritance: true,
    twoSessionIsolation: true,
    promptAndSchemaReduction: true,
    partialComponents: ['FT', 'TF'],
    offOnRecoveryWithoutRestart: true,
    lazyPlusToolsChange: true,
    codeModeSdkIsolation: Boolean(WorkerThreadCodeRuntime || ptc),
    httpSecurityAndRoundtrip: true,
    persistenceRoundtrip: true,
    legacyHostCompatibility: Boolean(FileSettings),
    globalPartialInheritRestore: Boolean(FileSettings),
    wincuToggleFreshAndReload: true,
    agentCreatedDisposedLifecycle: true,
    concurrentPostSerialized: true,
    mixedPostAndSlashCommandSerialized: true,
    newChatsOff: true,
    rememberLastChoice: true,
    issue254PtcCuaAndHostBridge: issue254Verified,
  }));
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  for (const [k, v] of Object.entries(oldEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
