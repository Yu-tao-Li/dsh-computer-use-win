import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { copyExtensionFixture, mockUiaEntry } from '../copy-extension-fixture.mjs';

const execFileAsync = promisify(execFile);

export const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
export const BASE_TMPDIR = os.tmpdir();
export const DEFAULT_DSH_MODULES = process.env.WCU_DSH_MODULES || 'C:\\Users\\Administrator\\.dsh\\profiles\\node_modules';
export const POWERSHELL_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');

const IGNORE_FILE_LOG_FILTER = source => {
  const name = path.basename(String(source));
  return !/^FILE_(LOG|INDEX|HISTORY)\./.test(name) && !name.endsWith('.file-log.lock');
};

export function resolveDshModules(required = false) {
  const dir = path.resolve(DEFAULT_DSH_MODULES);
  if (existsSync(path.join(dir, '@deepseek-ai', 'cordis', 'package.json'))) return dir;
  if (required) throw new Error(`DSH node_modules not found at ${dir}; set WCU_DSH_MODULES`);
  return null;
}

export function makePrivateTemp(directory) {
  if (process.platform !== 'win32') return;
  const command = String.raw`
$ErrorActionPreference='Stop'
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$acl=[Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true,$false)
foreach($owner in @($sid,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($owner,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
}
[IO.Directory]::SetAccessControl($env:WCU_PRIVATE_TEMP,$acl)
`;
  execFileSync(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command], {
    windowsHide: true,
    env: { ...process.env, WCU_PRIVATE_TEMP: directory },
  });
}

export async function withTempDir(prefix, fn, { privateTemp = false } = {}) {
  const dir = await mkdtemp(path.join(BASE_TMPDIR, prefix));
  if (privateTemp) makePrivateTemp(dir);
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => {});
  }
}

export async function until(predicate, timeoutMs = 15000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
    await new Promise(resolve => setTimeout(resolve, 35));
  }
}

export function parseToolJson(result) {
  assert.notEqual(result?.isError, true, `Unexpected MCP tool error: ${JSON.stringify(result)}`);
  const textPart = result?.content?.find(part => part?.type === 'text');
  assert.ok(textPart, `Expected text content in MCP result: ${JSON.stringify(result)}`);
  return JSON.parse(textPart.text);
}

export function toolErrorText(result) {
  return (result?.content ?? []).filter(p => p?.type === 'text').map(p => p.text).join('\n');
}

export function createSamplePngBuffer() {
  // Valid 1x1 RGBA PNG generated with exact CRC32 checksums.
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = buf => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcInput = Buffer.concat([typeBuf, data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(crcInput), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const sig = Buffer.from('89504e470d0a1a0a', 'hex');
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); // width
  ihdr.writeUInt32BE(1, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  // Minimal zlib-compressed 1x1 scanline (filter=0, R=0, G=128, B=255, A=255)
  const idat = Buffer.from('789c6360f8cf800f0002850180', 'hex');
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

export class McpTestClient {
  constructor(command, args = [], options = {}) {
    const env = {
      ...process.env,
      NODE_ENV: 'test',
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_BROWSER_HEADLESS: '1',
      WCU_INDICATOR: '0',
      ...(options.env || {}),
    };
    this.child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      ...options,
      windowsHide: true,
      env,
    });
    this.next = 1;
    this.pending = new Map();
    this.stderr = '';
    this.buffer = '';
    this.transcript = [];
    this.notifications = [];
    this.rawLines = [];
    this.exited = new Promise(resolve => {
      this.child.once('exit', (code, signal) => {
        this.fail(new Error(`MCP exited: ${code ?? signal}`));
        resolve({ code, signal });
      });
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', data => { this.stderr += data; });
    this.child.stdout.on('data', data => {
      this.buffer += data;
      let end;
      while ((end = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        if (!line.trim()) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        this.rawLines.push(message);
        if (message.method && !Object.hasOwn(message, 'id')) this.notifications.push(message);
        const wait = this.pending.get(message.id);
        if (wait) {
          clearTimeout(wait.timer);
          this.pending.delete(message.id);
          if (message.error) wait.reject(new Error(JSON.stringify(message.error)));
          else wait.resolve(message.result);
        }
      }
    });
    this.child.on('error', error => this.fail(error));
  }

  fail(error) {
    for (const wait of this.pending.values()) {
      clearTimeout(wait.timer);
      wait.reject(error);
    }
    this.pending.clear();
  }

  sendRaw(text) {
    this.child.stdin.write(text);
  }

  notify(method, params = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  request(method, params = {}, timeout = 30000) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout (${timeout}ms): ${method}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  requestWithId(id, method, params = {}, timeout = 30000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout (${timeout}ms): ${method}#${id}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async init(clientInfo = { name: 'wcu-e2e-client', version: '1.0.0' }) {
    const result = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo,
    });
    this.notify('notifications/initialized');
    return result;
  }

  async call(name, args = {}, timeout = 30000) {
    const result = await this.request('tools/call', { name, arguments: args }, timeout);
    this.transcript.push({ at: new Date().toISOString(), name, args, result });
    return result;
  }

  async close() {
    try { this.child.stdin.end(); } catch {}
    const winner = await Promise.race([
      this.exited.then(() => 'exited'),
      new Promise(resolve => setTimeout(() => resolve('timeout'), 1500)),
    ]);
    if (winner === 'timeout') {
      try { this.child.kill('SIGKILL'); } catch {}
      await Promise.race([this.exited, new Promise(resolve => setTimeout(resolve, 1000))]);
    }
  }
}

export async function createFakeUiaRoot({ slowMs = 0, customScript = null } = {}) {
  const root = await mkdtemp(path.join(BASE_TMPDIR, 'wcu-e2e-fakeuia-'));
  await copyExtensionFixture(root);
  await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true, filter: IGNORE_FILE_LOG_FILTER });
  await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
  await cp(path.join(REPO_ROOT, 'docs'), path.join(root, 'docs'), { recursive: true, filter: IGNORE_FILE_LOG_FILTER }).catch(() => {});
  await mkdir(path.join(root, 'scripts'), { recursive: true });
  const logFile = path.join(root, 'requests.jsonl');
  const spawnLogFile = path.join(root, 'spawns.log');
  const pngBase64 = createSamplePngBuffer().toString('base64');

  const uiaScript = customScript ?? `${mockUiaEntry}
[IO.File]::AppendAllText($env:WCU_FAKE_SPAWN_LOG, ("spawn:" + $PID + [char]10))
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress))
while($null -ne ($line=[Console]::In.ReadLine())) {
  if ($env:WCU_FAKE_LOG) { [IO.File]::AppendAllText($env:WCU_FAKE_LOG, $line + [char]10) }
  $r = $line | ConvertFrom-Json
  if ($env:WCU_FAKE_SLOW_MS -and [int]$env:WCU_FAKE_SLOW_MS -gt 0 -and $r.action -ne 'input_state') {
    Start-Sleep -Milliseconds ([int]$env:WCU_FAKE_SLOW_MS)
  }
  if ($r.action -eq 'input_state') {
    [Console]::WriteLine((@{id=$r.id;ok=$true;action='input_state';held=($env:WCU_FAKE_HELD -eq '1');fullscreen=($env:WCU_FAKE_FULLSCREEN -eq '1');notification=5;foreground=[long]($(if($env:WCU_FAKE_FOREGROUND){$env:WCU_FAKE_FOREGROUND}else{'1'}))} | ConvertTo-Json -Compress))
    continue
  }
  if ($r.action -eq 'screenshot') {
    [Console]::WriteLine((@{id=$r.id;ok=$true;action='screenshot';screenshot=@{mimeType='image/png';base64='${pngBase64}';width=1;height=1;dpiScale=1;imageScale=1}} | ConvertTo-Json -Depth 10 -Compress))
    continue
  }
  [Console]::WriteLine((@{id=$r.id;ok=$true;action=$r.action;verification='sent';windows=@();approved=$r.args._wcuLaunchApproved} | ConvertTo-Json -Depth 20 -Compress))
}
`;
  await writeFile(path.join(root, 'scripts/windows-uia.ps1'), uiaScript, 'utf8');
  return {
    root,
    logFile,
    spawnLogFile,
    pngBase64,
    serverPath: path.join(root, 'mcp/server.mjs'),
    async readRequests() {
      const raw = await readFile(logFile, 'utf8').catch(() => '');
      return raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    },
    async clearLog() {
      await rm(logFile, { force: true }).catch(() => {});
    },
    async spawnCount() {
      const raw = await readFile(spawnLogFile, 'utf8').catch(() => '');
      return raw.trim().split('\n').filter(Boolean).length;
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => {});
    },
  };
}

export async function withFakeUiaSession(optsOrEnv, fn) {
  const { slowMs = 0, env = {}, customScript = null } = optsOrEnv?.env !== undefined || optsOrEnv?.slowMs !== undefined || optsOrEnv?.customScript !== undefined
    ? optsOrEnv
    : { env: optsOrEnv ?? {} };
  const fake = await createFakeUiaRoot({ slowMs, customScript });
  const client = new McpTestClient(process.execPath, [fake.serverPath], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_BROWSER_LANE: 'off',
      WCU_INDICATOR: '0',
      WCU_FAKE_LOG: fake.logFile,
      WCU_FAKE_SPAWN_LOG: fake.spawnLogFile,
      WCU_FAKE_HELD: '0',
      WCU_FAKE_FULLSCREEN: '0',
      WCU_FAKE_FOREGROUND: '1',
      WCU_FAKE_SLOW_MS: String(slowMs || 0),
      WCU_SETTINGS_JSON: undefined,
      WCU_WORK_MODE: undefined,
      WCU_TOOL_MODE: undefined,
      WCU_ENABLED_TOOLS: undefined,
      WCU_COMPUTER_USE_ENABLED: undefined,
      WCU_BROWSER_ENABLED: undefined,
      ...env,
    },
  });
  try {
    const init = await client.init();
    return await fn({ client, fake, init });
  } finally {
    await client.close();
    await fake.cleanup();
  }
}

export async function createHttpTestServer(handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(error => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: error.message }));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    server,
    port: address.port,
    baseUrl,
    trustedHeaders(extra = {}) {
      return {
        host: `127.0.0.1:${address.port}`,
        origin: baseUrl,
        'x-wcu-request': '1',
        'sec-fetch-site': 'same-origin',
        connection: 'close',
        ...extra,
      };
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
}

export async function runPowerShell(scriptText, { env = {}, timeout = 30000 } = {}) {
  const encoded = Buffer.from(scriptText, 'utf16le').toString('base64');
  try {
    const result = await execFileAsync(
      POWERSHELL_EXE,
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        env: { ...process.env, ...env },
      }
    );
    return { code: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  } catch (error) {
    return {
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? error.message ?? '',
    };
  }
}

export async function createDshHostFixture({
  modulesDir = resolveDshModules(true),
  useLegacy = false,
  withWebServer = true,
  withSystemPromptSection = true,
  withProjections = !useLegacy,
  withCommands = !useLegacy,
  withSessions = !useLegacy,
  withAgents = !useLegacy,
  withPolicy = false,
  initialConfig = { mode: 'full', indicatorEnabled: false, progressOverlayEnabled: false },
  customUiaScript = null,
} = {}) {
  // The F7 tests switch tools per conversation, which needs the chat switch on
  // in settings (off by default; while it is off every conversation follows
  // the settings). A test of that paused state passes showChatControls: false.
  initialConfig = { showChatControls: true, ...initialConfig };
  const root = await mkdtemp(path.join(BASE_TMPDIR, 'wcu-e2e-dsh-'));
  const pluginRoot = path.join(root, 'plugin');
  const peers = path.join(pluginRoot, 'node_modules', '@deepseek-ai');
  await mkdir(peers, { recursive: true });
  for (const entry of ['mcp', 'scripts', 'extension', 'extension-host', 'package.json', 'docs']) {
    await cp(path.join(REPO_ROOT, entry), path.join(pluginRoot, entry), {
      recursive: true,
      filter: IGNORE_FILE_LOG_FILTER,
    });
  }
  const require = createRequire(path.join(modulesDir, '../package.json'));
  const load = name => import(pathToFileURL(require.resolve(name)).href);
  for (const pkg of ['schemastery', 'cosmokit', 'dsh-mcp-client']) {
    await symlink(path.dirname(require.resolve(`@deepseek-ai/${pkg}/package.json`)), path.join(peers, pkg), 'junction');
  }

  const dispatchLog = path.join(root, 'dispatch.jsonl');
  const pngBase64 = createSamplePngBuffer().toString('base64');
  await writeFile(path.join(pluginRoot, 'scripts/windows-uia.ps1'), customUiaScript ?? `param([switch]$Persistent)
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress))
while($null -ne ($line=[Console]::In.ReadLine())) {
  [IO.File]::AppendAllText('${dispatchLog.replaceAll("'", "''")}', $line + [char]10)
  $r = $line | ConvertFrom-Json
  if ($r.action -eq 'input_state') { [Console]::WriteLine((@{id=$r.id;ok=$true;action='input_state';held=$false;fullscreen=$false;notification=5;foreground=1}|ConvertTo-Json -Compress)); continue }
  if ($r.action -eq 'screenshot') { [Console]::WriteLine((@{id=$r.id;ok=$true;action='screenshot';screenshot=@{mimeType='image/png';base64='${pngBase64}';width=1;height=1;dpiScale=1;imageScale=1}}|ConvertTo-Json -Depth 6 -Compress)); continue }
  [Console]::WriteLine((@{id=$r.id;ok=$true;action=$r.action;windows=@();approved=$r.args._wcuLaunchApproved}|ConvertTo-Json -Depth 12 -Compress))
}
`, 'utf8');

  const oldEnv = {
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    NODE_ENV: process.env.NODE_ENV,
    WCU_TEST_NO_TAKEOVER: process.env.WCU_TEST_NO_TAKEOVER,
    WCU_INDICATOR: process.env.WCU_INDICATOR,
    WCU_BROWSER_HEADLESS: process.env.WCU_BROWSER_HEADLESS,
    WCU_BROWSER_VISIBLE: process.env.WCU_BROWSER_VISIBLE,
  };
  process.env.TEMP = root;
  process.env.TMP = root;
  process.env.NODE_ENV = 'test';
  process.env.WCU_TEST_NO_TAKEOVER = '1';
  process.env.WCU_INDICATOR = '0';
  process.env.WCU_BROWSER_HEADLESS = '1';
  process.env.WCU_BROWSER_VISIBLE = '0';

  let ctx;
  const restoreEnv = () => {
    for (const [k, v] of Object.entries(oldEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  try {
  const [{ Context, resolveConfig }, { ToolRuntime }, { updateVolatile }] = await Promise.all([
    load('@deepseek-ai/cordis'),
    load('@deepseek-ai/dsh-tools'),
    load('@deepseek-ai/cosmokit'),
  ]);
  ctx = new Context();
  ctx.provide('profileContext', { home: root, dir: root, name: 'wcu-e2e-host' });

  let systemPrompt = null;
  if (useLegacy) {
    ctx.provide('systemPrompt', { tools() { return () => {}; }, section() { return () => {}; }, getSectionOrder() { return 0; } });
  } else {
    const { SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt');
    systemPrompt = new SystemPrompt(ctx, {});
  }

  let webServer = null;
  let webServerPort = null;
  if (withWebServer) {
    const { WebServer } = await load('@deepseek-ai/dsh-host-webserver');
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
    webServer = ctx.webServer ?? ctx.get?.('webServer');
    webServerPort = webServer?.port ?? null;
  }

  const tools = new ToolRuntime(ctx);
  if (useLegacy) {
    // Match legacy 0.1.x hosts where tools.restrict is absent.
    tools.restrict = undefined;
  }

  let sessionProjections = null;
  if (withProjections) {
    const { SessionProjectionRegistry } = await load('@deepseek-ai/dsh-session-projection');
    sessionProjections = new SessionProjectionRegistry(ctx);
  }

  let commandRuntime = null;
  if (withCommands) {
    const { CommandRuntime } = await load('@deepseek-ai/dsh-commands');
    commandRuntime = new CommandRuntime(ctx);
  }

  let SessionClass = null;
  let sessions = null;
  if (withSessions) {
    let SessionStore = null;
    ({ Session: SessionClass, SessionStore } = await load('@deepseek-ai/dsh-session'));
    if (SessionStore) {
      await ctx.plugin(SessionStore);
      sessions = ctx.get('sessions');
    }
  }

  let agents = null;
  if (withAgents) {
    const { AgentRegistry } = await load('@deepseek-ai/dsh-agent');
    await ctx.plugin(AgentRegistry);
    agents = ctx.get('agents');
  }

  let createScope = null;
  if (!useLegacy) {
    ({ createScope } = await load('@deepseek-ai/dsh-scope'));
  }

  let approvalState = { policy: 'ask', sandboxMode: 'workspace-write', choice: 'allowed-once', asks: [] };
  if (withPolicy) {
    ctx.provide('approval', {
      request: async req => { approvalState.asks.push(req); return approvalState.choice; },
      effectivePolicy: () => approvalState.policy,
    });
    ctx.provide('sandboxPolicy', {
      resolve: () => ({ mode: approvalState.sandboxMode, workspaceRoot: root }),
    });
  }

  // Optional 0.2.2 native executor plugin if present.
  try { await ctx.plugin(await load('@deepseek-ai/dsh-tool-executor-native')); } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
  }

  // Settings provider: FileSettings in legacy mode, or SettingsForms + ConfigEditor in modern mode.
  let settingsService = null;
  let editorRaw = { ...initialConfig };
  let settingsEntry = null;
  let settingsFile = path.join(root, 'saved-settings.json');
  const adapter = await import(pathToFileURL(path.join(pluginRoot, 'mcp/dsh-plugin.mjs')).href);

  const dshSettingsMod = await load('@deepseek-ai/dsh-settings').catch(() => ({}));
  if (useLegacy || typeof dshSettingsMod.SettingsForms !== 'function') {
    const { default: FileSettings } = await load('@deepseek-ai/dsh-settings-file');
    await writeFile(settingsFile, JSON.stringify({ 'windows-computer-use': initialConfig }));
    await ctx.plugin(FileSettings, { path: settingsFile, watch: false });
    settingsService = ctx.settings;
  } else {
    const { SettingsForms } = dshSettingsMod;
    const editor = {
      documentPath: path.join(root, 'profile-patch.json'),
      entries: () => (settingsEntry ? [settingsEntry] : []),
      configuration: () => (settingsEntry ? [{ entry: settingsEntry, inherited: {}, override: editorRaw }] : []),
      edit: async (target, change) => {
        const next = change(editorRaw, {});
        resolveConfig({ Config: adapter.Config }, next);
        const parsed = adapter.Config(next);
        for (const key of Object.keys(parsed)) {
          if (typeof parsed[key]?.get === 'function') {
            updateVolatile((target.fiber.effectiveConfig ?? target.fiber.config)[key], parsed[key]);
          }
        }
        editorRaw = next;
        target.options.config = editorRaw;
        await writeFile(editor.documentPath, JSON.stringify(editorRaw, null, 2));
      },
    };
    ctx.provide('configEditor', editor);
    ctx.provide('loader', { await: async () => {} });
    settingsService = new SettingsForms(ctx);
  }

  const logged = [];
  try {
    ctx.logger.exporter({ colors: 0, export: msg => logged.push(String(msg.content ?? (msg.args ?? []).map(String).join(' '))) });
  } catch {}

  let disposeParitySection = () => {};
  if (systemPrompt && withSystemPromptSection) {
    disposeParitySection = systemPrompt.section({
      name: 'mcp:wincu',
      order: 60,
      text: 'Windows Computer Use MCP instructions parity section.',
    });
  }

  let loaderVersion = '1.0.0';
  try { loaderVersion = require('@deepseek-ai/cordis-plugin-loader/package.json').version; } catch {}
  const [loaderMajor, loaderMinor] = loaderVersion.split('.').map(Number);
  const keepsWrapper = loaderMajor > 1 || (loaderMajor === 1 && loaderMinor >= 1);

  const fiber = ctx.plugin(adapter, initialConfig);
  settingsEntry = {
    id: 1,
    options: { id: 'mcp-dsh-computer-use-win', name: 'dsh-computer-use-win/mcp/dsh-plugin.mjs', config: editorRaw },
    fiber: keepsWrapper ? fiber : fiber.ctx.fiber,
  };

  await fiber;
  if (webServer) {
    await until(() => Boolean(webServer.port), 15000, 'WebServer port');
    webServerPort = webServer.port;
  }

  const createdSessions = [];
  const createAgentSession = async sessionId => {
    const dir = path.join(root, 'sessions', sessionId);
    await mkdir(dir, { recursive: true });
    let session = null;
    if (sessions) {
      session = sessions.create(sessionId);
    } else if (SessionClass) {
      session = new SessionClass(sessionId);
    } else {
      session = { id: sessionId, dir, events: [], async append(type, data) { const ev = { seq: this.events.length + 1, type, data }; this.events.push(ev); return ev; }, async close() {} };
    }
    const agent = { id: sessionId, session };
    const scope = createScope ? createScope(ctx, agent) : { ctx, dispose: () => {} };
    if (!agent.ctx) agent.ctx = scope.ctx;
    const unregister = agents ? agents.register(agent) : null;
    createdSessions.push({ session, scope, unregister });
    return { agent, session, scope };
  };

  const executeTool = async (agent, shortName, args = {}) => {
    const name = shortName.startsWith('mcp__wincu__') ? shortName : `mcp__wincu__windows_computer_use_${shortName}`;
    const callId = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const signal = new AbortController().signal;
    if (typeof tools.setExecutor === 'function') {
      return (await tools.execute({ calls: [{ id: callId, name, arguments: JSON.stringify(args) }], agent, signal })).results[0].result;
    }
    return tools.execute({ callId, name, arguments: args, agent, signal });
  };

  return {
    root,
    pluginRoot,
    ctx,
    adapter,
    tools,
    systemPrompt,
    webServer,
    get port() { return webServerPort ?? webServer?.port ?? null; },
    get baseUrl() { return (webServerPort ?? webServer?.port) ? `http://127.0.0.1:${webServerPort ?? webServer.port}` : null; },
    sessionProjections,
    commandRuntime,
    sessions,
    agents,
    settingsService,
    settingsEntry,
    approvalState,
    logged,
    dispatchLog,
    createAgentSession,
    executeTool,
    wincuToolNames: (scope) => tools.schemas(scope).map(t => t.name).filter(n => n.startsWith('mcp__wincu__')).sort(),
    trustedHeaders(extra = {}) {
      const p = webServerPort ?? webServer?.port;
      return {
        host: `127.0.0.1:${p}`,
        origin: `http://127.0.0.1:${p}`,
        'x-wcu-request': '1',
        'sec-fetch-site': 'same-origin',
        connection: 'close',
        ...extra,
      };
    },
    async readDispatches() {
      const raw = await readFile(dispatchLog, 'utf8').catch(() => '');
      return raw.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    },
    async dispose() {
      try { disposeParitySection(); } catch {}
      for (const item of createdSessions) {
        try { item.unregister?.(); } catch {}
        try { await item.scope?.dispose?.(); } catch {}
        try { await item.session?.close?.(); } catch {}
      }
      try { await ctx.fiber.dispose(); } catch {}
      restoreEnv();
      await new Promise(resolve => setTimeout(resolve, 150));
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => {});
    },
  };
  } catch (err) {
    try { await ctx?.fiber?.dispose?.(); } catch {}
    restoreEnv();
    await new Promise(resolve => setTimeout(resolve, 150));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => {});
    throw err;
  }
}

export async function runElectronUiScenario(scenario, payload = {}) {
  const require = createRequire(import.meta.url);
  const electronExe = require('electron');
  const reactEntry = require.resolve('react');
  const reactDomEntry = require.resolve('react-dom/client');
  return await withTempDir('wcu-e2e-ui-', async root => {
    const env = {
      ...process.env,
      ELECTRON_NO_ATTACH_CONSOLE: '1',
      WCU_E2E_UI_ROOT: root,
      WCU_E2E_SCENARIO: scenario,
      WCU_E2E_PAYLOAD: JSON.stringify(payload),
      WCU_REACT_ENTRY: reactEntry,
      WCU_REACT_DOM_ENTRY: reactDomEntry,
      WCU_REPO_ROOT: REPO_ROOT,
    };
    delete env.ELECTRON_RUN_AS_NODE;
    const harnessPath = path.join(import.meta.dirname, 'electron-ui-harness.cjs');
    const result = await new Promise((resolve, reject) => {
      const child = spawn(electronExe, [harnessPath], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
      let stdout = '', stderr = '';
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error(`Electron UI scenario '${scenario}' timed out`));
      }, 60000);
      child.stdout.setEncoding('utf8').on('data', d => { stdout += d; });
      child.stderr.setEncoding('utf8').on('data', d => { stderr += d; });
      child.once('error', err => { clearTimeout(timer); reject(err); });
      child.once('close', code => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(`Electron UI scenario '${scenario}' failed (exit ${code}): ${stderr || stdout}`));
          return;
        }
        try {
          const line = stdout.trim().split(/\r?\n/).at(-1);
          resolve(JSON.parse(line));
        } catch (err) {
          reject(new Error(`Electron UI scenario '${scenario}' returned invalid JSON: ${stdout}\n${stderr}`));
        }
      });
    });
    return result;
  });
}

export async function createWsbTestShim(dir, exeName = 'wsb-test-shim.exe') {
  const exePath = path.join(dir, exeName);
  const csSource = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Xml;

public static class WcuWsbTestShim {
  private static string JsonString(string s) {
    if (s == null) return "null";
    var sb = new StringBuilder(s.Length + 8);
    sb.Append('"');
    foreach (char ch in s) {
      switch (ch) {
        case '"': sb.Append("\\\""); break;
        case '\\': sb.Append("\\\\"); break;
        case '\b': sb.Append("\\b"); break;
        case '\f': sb.Append("\\f"); break;
        case '\n': sb.Append("\\n"); break;
        case '\r': sb.Append("\\r"); break;
        case '\t': sb.Append("\\t"); break;
        default:
          if (ch < 32) sb.AppendFormat("\\u{0:x4}", (int)ch);
          else sb.Append(ch);
          break;
      }
    }
    sb.Append('"');
    return sb.ToString();
  }

  public static int Main(string[] args) {
    string mode = Environment.GetEnvironmentVariable("WCU_E2E_WSB_SHIM_MODE") ?? "guest";
    if (mode == "timeout") {
      Thread.Sleep(15000);
      return 0;
    }
    if (args.Length < 1 || !File.Exists(args[0])) {
      return 2;
    }
    string wsbXml = File.ReadAllText(args[0], Encoding.UTF8);
    string xmlTraceFile = Environment.GetEnvironmentVariable("WCU_E2E_WSB_XML_FILE");
    if (!string.IsNullOrEmpty(xmlTraceFile)) {
      File.WriteAllText(xmlTraceFile, wsbXml, Encoding.UTF8);
    }
    var doc = new XmlDocument();
    doc.LoadXml(wsbXml);
    var maps = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    foreach (XmlNode node in doc.SelectNodes("/Configuration/MappedFolders/MappedFolder")) {
      string host = node["HostFolder"] != null ? node["HostFolder"].InnerText : "";
      string sandbox = node["SandboxFolder"] != null ? node["SandboxFolder"].InnerText : "";
      if (!string.IsNullOrEmpty(sandbox)) maps[sandbox] = host;
    }
    string workerHost = maps.ContainsKey(@"C:\WincuWorker") ? maps[@"C:\WincuWorker"] : "";
    string relayHost = maps.ContainsKey(@"C:\WincuRelay") ? maps[@"C:\WincuRelay"] : "";
    if (mode == "failed") {
      string reason = Environment.GetEnvironmentVariable("WCU_E2E_WSB_FAIL_REASON") ?? "WCU_WSB_TEST_GUEST_FAILED: simulated guest error";
      File.WriteAllText(Path.Combine(relayHost, "failed"), reason, new UTF8Encoding(false));
      Thread.Sleep(300);
      return 1;
    }
    string guestScript = Path.Combine(workerHost, "scripts", "wsb-desktop.ps1");
    var psi = new ProcessStartInfo {
      FileName = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), @"WindowsPowerShell\v1.0\powershell.exe"),
      Arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File \"" + guestScript + "\" -Mode Guest -GuestRoot \"" + relayHost + "\"",
      UseShellExecute = false,
      CreateNoWindow = true,
      WindowStyle = ProcessWindowStyle.Hidden,
    };
    int exitCode;
    using (var proc = Process.Start(psi)) {
      proc.WaitForExit();
      exitCode = proc.ExitCode;
    }
    string traceFile = Environment.GetEnvironmentVariable("WCU_E2E_WSB_TRACE_FILE");
    if (!string.IsNullOrEmpty(traceFile)) {
      string readyPath = Path.Combine(relayHost, "ready");
      string outPath = Path.Combine(relayHost, "out.ndjson");
      string closedPath = Path.Combine(relayHost, "closed");
      string settingsPath = Path.Combine(relayHost, "settings.json");
      string activityPath = Path.Combine(relayHost, "activity.json");
      long outBytes = File.Exists(outPath) ? new FileInfo(outPath).Length : 0;
      string settingsJson = File.Exists(settingsPath) ? File.ReadAllText(settingsPath, Encoding.UTF8) : null;
      string activityJson = File.Exists(activityPath) ? File.ReadAllText(activityPath, Encoding.UTF8) : null;
      string json = "{"
        + "\"relayDir\":" + JsonString(relayHost) + ","
        + "\"readyExists\":" + (File.Exists(readyPath) ? "true" : "false") + ","
        + "\"outNdjsonBytes\":" + outBytes + ","
        + "\"closedExists\":" + (File.Exists(closedPath) ? "true" : "false") + ","
        + "\"settingsJson\":" + JsonString(settingsJson) + ","
        + "\"activityJson\":" + JsonString(activityJson) + ","
        + "\"guestExitCode\":" + exitCode
        + "}";
      File.WriteAllText(traceFile, json, new UTF8Encoding(false));
    }
    return exitCode;
  }
}
`;
  const psScript = `
$ErrorActionPreference = 'Stop'
$src = @'
${csSource}
'@
Add-Type -TypeDefinition $src -OutputAssembly '${exePath.replaceAll("'", "''")}' -OutputType WindowsApplication -ReferencedAssemblies @('System.Xml.dll')
`;
  const out = await runPowerShell(psScript);
  if (out.code !== 0) {
    throw new Error(`Failed to compile WSB test shim: ${out.stderr || out.stdout}`);
  }
  return exePath;
}
