import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pluginDataRoot } from './data-paths.mjs';

const script = fileURLToPath(new URL('../scripts/hyperv-desktop.ps1', import.meta.url));
const wsbScript = fileURLToPath(new URL('../scripts/wsb-desktop.ps1', import.meta.url));
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
const scriptArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script];
const wsbScriptArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', wsbScript];

const REMOTE_HOST_ERROR = 'WCU_REMOTE_HOST_REQUIRED: enter the remote Windows address (IP or computer name, optional :port) in Computer Use settings.';
const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const GUID_CREDENTIAL_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.credential\.xml$/i;

// Pluggable VM backend interface (#101): Hyper-V covers local Hyper-V VMs,
// Windows Sandbox (wsb) covers ephemeral local sandboxes, and WinRM covers
// VMware, VirtualBox, and other Windows machines with WinRM enabled (including
// Windows Home hosts). Every backend implements:
// { id, capabilities, start(mode, target, env), configure(target), probe(options?) }.
export function parseRemoteHost(text) {
  if (typeof text !== 'string') throw new Error(REMOTE_HOST_ERROR);
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\u0000-\u001f\s]/.test(trimmed)) {
    throw new Error(REMOTE_HOST_ERROR);
  }
  let host, portText;
  const bracketed = trimmed.match(/^\[([0-9A-Fa-f:]+)\](?::(\d+))?$/);
  if (bracketed) {
    host = bracketed[1];
    portText = bracketed[2];
    if (isIP(host) !== 6) throw new Error(REMOTE_HOST_ERROR);
  } else {
    const simple = trimmed.match(/^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(?::(\d+))?$/);
    if (!simple) throw new Error(REMOTE_HOST_ERROR);
    host = simple[1];
    portText = simple[2];
  }
  let port = 5985;
  if (portText !== undefined) {
    port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(REMOTE_HOST_ERROR);
  }
  return { host, port };
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchTrustedHosts(trustedHostsText, target) {
  if (typeof target !== 'string' || !target.trim()) return null;
  let candidate;
  try {
    candidate = parseRemoteHost(target).host;
  } catch {
    const trimmed = target.trim();
    const bracketed = trimmed.match(/^\[([0-9A-Fa-f:]+)\](?::\d+)?$/);
    if (bracketed) candidate = bracketed[1];
    else candidate = trimmed.replace(/:\d+$/, '');
  }
  if (!candidate) return null;
  if (typeof trustedHostsText !== 'string' || !trustedHostsText.trim()) return false;
  const entries = trustedHostsText.split(/[,;]/).map(item => item.trim()).filter(Boolean);
  for (const entry of entries) {
    if (entry === '*') return true;
    const normalized = entry.startsWith('[') && entry.endsWith(']') ? entry.slice(1, -1) : entry;
    const regex = new RegExp('^' + escapeRegExp(normalized).replace(/\\\*/g, '.*').replace(/\\\?/g, '.') + '$', 'i');
    if (regex.test(candidate)) return true;
  }
  return false;
}

function validHypervTarget(target) {
  return typeof target === 'string' && target.trim().length > 0 && !target.startsWith('-') && !/[\u0000-\u001f]/.test(target);
}

export function vmCredentialKey(backendId, target, probeResult = null) {
  if (backendId === 'wsb') return null;
  if (typeof target !== 'string' || !target.trim()) return null;
  const trimmed = target.trim();
  if (backendId === 'winrm') {
    let parsed;
    try { parsed = parseRemoteHost(trimmed); } catch { return null; }
    const canonical = parsed.host.includes(':') ? `[${parsed.host}]:${parsed.port}` : `${parsed.host}:${parsed.port}`;
    const hex = createHash('sha256').update(canonical.toLowerCase(), 'utf8').digest('hex').slice(0, 32);
    return `winrm-${hex}`;
  }
  if (backendId === 'virtualbox') {
    return UUID_PATTERN.test(trimmed) ? `vbox-${trimmed.toLowerCase()}` : null;
  }
  if (backendId === 'hyperv') {
    if (UUID_PATTERN.test(trimmed)) return trimmed.toLowerCase();
    const machines = Array.isArray(probeResult?.machines) ? probeResult.machines : [];
    const matched = machines.find(m => typeof m?.name === 'string' && m.name.toLowerCase() === trimmed.toLowerCase() && typeof m?.id === 'string');
    return matched ? matched.id.toLowerCase() : null;
  }
  return null;
}

export function hasVmCredential(backendId, target, { env = process.env, dataRoot, probeResult = null } = {}) {
  if (backendId === 'wsb') return null;
  if (typeof target !== 'string' || !target.trim()) return false;
  let root = dataRoot;
  if (!root) {
    try { root = pluginDataRoot(env); } catch { return null; }
  }
  const credDir = path.join(root, 'hyperv');
  const key = vmCredentialKey(backendId, target, probeResult);
  if (key) {
    return existsSync(path.join(credDir, `${key}.credential.xml`));
  }
  if (backendId === 'hyperv') {
    if (!existsSync(credDir)) return false;
    try {
      const entries = readdirSync(credDir);
      return entries.some(name => GUID_CREDENTIAL_PATTERN.test(name)) ? null : false;
    } catch {
      return null;
    }
  }
  return false;
}

export const GUEST_DESKTOP_LOCKED_CODE = 'WCU_HYPERV_DESKTOP_LOCKED';

function detectGuestLocked(probeResult, lastError) {
  if (probeResult?.guestLocked === true || probeResult?.details?.guestLocked === true) return true;
  if (probeResult?.missing === GUEST_DESKTOP_LOCKED_CODE) return true;
  if (probeResult?.errorCode === GUEST_DESKTOP_LOCKED_CODE || probeResult?.guestLockCode === GUEST_DESKTOP_LOCKED_CODE) return true;
  if (typeof lastError === 'string' && lastError.includes(GUEST_DESKTOP_LOCKED_CODE)) return true;
  if (typeof probeResult?.error === 'string' && probeResult.error.includes(GUEST_DESKTOP_LOCKED_CODE)) return true;
  if (probeResult?.guestLocked === false || probeResult?.details?.guestLocked === false) return false;
  return null;
}

function detectGuestLockSource(probeResult, lastError, guestLocked) {
  if (guestLocked !== true) return null;
  const direct = probeResult?.lockSource ?? probeResult?.details?.lockSource ?? probeResult?.guestLockSource;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  if (probeResult?.missing === GUEST_DESKTOP_LOCKED_CODE) return 'configure';
  if (typeof lastError === 'string' && lastError.includes(GUEST_DESKTOP_LOCKED_CODE)) return 'last_error';
  return 'probe';
}

export function normalizeVmConfigureResult(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const missing = typeof raw.missing === 'string' && raw.missing.trim() ? raw.missing.trim() : null;
  const guestLocked = raw.guestLocked === true || missing === GUEST_DESKTOP_LOCKED_CODE;
  const effectiveMissing = missing ?? (guestLocked ? GUEST_DESKTOP_LOCKED_CODE : null);
  const errorCode = guestLocked
    ? GUEST_DESKTOP_LOCKED_CODE
    : (effectiveMissing ?? (typeof raw.errorCode === 'string' && raw.errorCode.trim() ? raw.errorCode.trim() : null));
  const guestLockState = guestLocked ? 'locked' : (raw.guestLocked === false ? 'unlocked' : 'unknown');
  const ready = raw.ok === true && !effectiveMissing && !guestLocked;
  return {
    ...raw,
    ...(guestLocked ? { guestLocked: true, missing: effectiveMissing } : {}),
    ready,
    guestLockState,
    guestLockCode: guestLocked ? GUEST_DESKTOP_LOCKED_CODE : null,
    errorCode,
  };
}

function extractGuestAdditions(backendId, probeResult, target) {
  if (backendId !== 'virtualbox') return null;
  const trimmedTarget = typeof target === 'string' ? target.trim() : '';
  const machines = Array.isArray(probeResult?.machines) ? probeResult.machines : null;
  if (trimmedTarget && machines) {
    const match = machines.find(m => typeof m?.id === 'string' && m.id.toLowerCase() === trimmedTarget.toLowerCase());
    if (match && match.guestAdditions && typeof match.guestAdditions === 'object') {
      return {
        ...match.guestAdditions,
        targetFound: true,
        targetId: match.id,
        targetName: match.name,
        targetRunning: Boolean(match.running),
      };
    }
    if (probeResult?.guestAdditions && typeof probeResult.guestAdditions === 'object') {
      return probeResult.guestAdditions;
    }
    return {
      status: 'target-not-found',
      ready: false,
      serviceRunning: false,
      runLevel: 0,
      version: null,
      targetFound: false,
      targetId: trimmedTarget,
      targetRunning: false,
    };
  }
  return probeResult?.guestAdditions ?? probeResult?.details?.guestAdditions ?? null;
}

export function buildVmDiagnostics({
  backendId = 'hyperv',
  target = '',
  probeResult = null,
  lastError = '',
  credentialExists,
  env = process.env,
  dataRoot,
} = {}) {
  const normalizedTarget = typeof target === 'string' ? target.trim() : '';
  let targetValid = false;
  if (backendId === 'wsb') {
    targetValid = true;
  } else if (backendId === 'hyperv') {
    targetValid = validHypervTarget(normalizedTarget);
  } else if (backendId === 'winrm') {
    try { parseRemoteHost(normalizedTarget); targetValid = true; } catch { targetValid = false; }
  } else if (backendId === 'virtualbox') {
    targetValid = UUID_PATTERN.test(normalizedTarget);
  }

  let credentialConfigured;
  if (backendId === 'wsb') {
    credentialConfigured = null;
  } else if (typeof credentialExists === 'boolean') {
    credentialConfigured = credentialExists;
  } else if (!targetValid) {
    credentialConfigured = false;
  } else {
    credentialConfigured = hasVmCredential(backendId, normalizedTarget, { env, dataRoot, probeResult });
  }

  const available = typeof probeResult?.available === 'boolean' ? probeResult.available : null;
  const reason = typeof probeResult?.reason === 'string' ? probeResult.reason : null;

  let vmConfigured = false;
  if (backendId === 'wsb') {
    vmConfigured = available === true;
  } else if (backendId === 'hyperv') {
    vmConfigured = targetValid && credentialConfigured !== false;
  } else {
    vmConfigured = targetValid && credentialConfigured === true;
  }

  const guestLocked = detectGuestLocked(probeResult, lastError);
  const guestLockState = guestLocked === true ? 'locked' : (guestLocked === false ? 'unlocked' : 'unknown');
  const guestLockCode = guestLocked === true ? GUEST_DESKTOP_LOCKED_CODE : null;
  const guestLockSource = detectGuestLockSource(probeResult, lastError, guestLocked);
  const missingCode = typeof probeResult?.missing === 'string' && probeResult.missing.trim()
    ? probeResult.missing.trim()
    : guestLockCode;
  const errorCode = guestLockCode ?? missingCode ?? null;
  const vmmsStatus = backendId === 'hyperv'
    ? (probeResult?.vmmsStatus ?? probeResult?.details?.vmmsStatus ?? null)
    : null;

  let trustedHostMatched = null;
  if (backendId === 'winrm') {
    if (typeof probeResult?.trustedHostMatched === 'boolean') {
      trustedHostMatched = probeResult.trustedHostMatched;
    } else if (typeof probeResult?.details?.trustedHostMatched === 'boolean') {
      trustedHostMatched = probeResult.details.trustedHostMatched;
    } else if (normalizedTarget && typeof probeResult?.details?.trustedHosts === 'string') {
      trustedHostMatched = matchTrustedHosts(probeResult.details.trustedHosts, normalizedTarget);
    } else if (normalizedTarget && probeResult?.details?.trustedHostsWildcard === true) {
      trustedHostMatched = true;
    } else if (normalizedTarget && probeResult?.details?.trustedHostsConfigured === false) {
      trustedHostMatched = false;
    }
  }

  const guestAdditions = extractGuestAdditions(backendId, probeResult, normalizedTarget);

  return {
    backend: backendId,
    target: normalizedTarget,
    available,
    reason,
    vmConfigured,
    guestLocked,
    guestLockState,
    guestLockCode,
    guestLockSource,
    errorCode,
    vmmsStatus,
    trustedHostMatched,
    guestAdditions,
    credentialConfigured,
  };
}

function attachDiagnostics(backendId, probeResult, options = {}) {
  const diagnostics = buildVmDiagnostics({
    backendId,
    target: options?.target ?? '',
    probeResult,
    lastError: options?.lastError ?? '',
    credentialExists: options?.credentialExists,
    env: options?.env ?? process.env,
    dataRoot: options?.dataRoot,
  });
  return {
    ...probeResult,
    vmConfigured: diagnostics.vmConfigured,
    guestLocked: diagnostics.guestLocked,
    guestLockState: diagnostics.guestLockState,
    guestLockCode: diagnostics.guestLockCode,
    guestLockSource: diagnostics.guestLockSource,
    ...(diagnostics.errorCode ? { errorCode: diagnostics.errorCode } : {}),
    vmmsStatus: diagnostics.vmmsStatus,
    trustedHostMatched: diagnostics.trustedHostMatched,
    guestAdditions: diagnostics.guestAdditions,
    diagnostics,
  };
}

export function makeConfigure(startFn, fallbackError = 'The VM connection could not be configured.', timeoutMs = 85_000) {
  return (target, env = process.env) => new Promise((resolve, reject) => {
    const worker = startFn('Configure', target, env);
    let stdout = '', stderr = '';
    let timedOut = false;
    const deadline = setTimeout(() => { timedOut = true; worker.kill(); }, timeoutMs);
    worker.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-8192); });
    worker.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
    worker.once('error', error => { clearTimeout(deadline); reject(error); });
    worker.once('close', code => {
      clearTimeout(deadline);
      if (timedOut) {
        reject(new Error('WCU_VM_CONFIGURE_TIMEOUT: Connection setup timed out.'));
        return;
      }
      if (code !== 0) { reject(new Error(stderr.trim() || fallbackError)); return; }
      try { resolve(normalizeVmConfigureResult(JSON.parse(stdout.trim().split(/\r?\n/).at(-1)))); }
      catch { reject(new Error('Windows did not return a connection result.')); }
    });
  });
}

function runProbe(targetScriptArgs, extraArgs, backendId, timeoutError, failError, parseError, env) {
  return new Promise(resolve => {
    const worker = spawn(powershell, [...targetScriptArgs, ...extraArgs], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...(env ? { env } : {}),
    });
    let stdout = '', stderr = '';
    let timedOut = false;
    let listTooLarge = false;
    const deadline = setTimeout(() => { timedOut = true; worker.kill(); }, 20_000);
    worker.stdout.setEncoding('utf8').on('data', chunk => {
      if (listTooLarge) return;
      if (stdout.length + chunk.length > 1024 * 1024) {
        listTooLarge = true;
        worker.kill();
      } else stdout += chunk;
    });
    worker.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
    worker.once('error', error => {
      clearTimeout(deadline);
      resolve({ ok: false, backend: backendId, error: String(error.message || error) });
    });
    worker.once('close', code => {
      clearTimeout(deadline);
      if (timedOut) { resolve({ ok: false, backend: backendId, error: timeoutError }); return; }
      if (listTooLarge) { resolve({ ok: false, backend: backendId, error: 'The VM inventory exceeds the response limit.' }); return; }
      if (code !== 0) { resolve({ ok: false, backend: backendId, error: stderr.trim() || failError }); return; }
      try { resolve(JSON.parse(stdout.trim().split(/\r?\n/).at(-1))); }
      catch { resolve({ ok: false, backend: backendId, error: parseError }); }
    });
  });
}

function startHyperv(mode, name, env = process.env) {
  if (process.platform !== 'win32') throw new Error('WCU_HYPERV_UNAVAILABLE: use a native Windows DSH host to run in Hyper-V.');
  // A saved name controls one exact VM. Nothing from a tool request becomes a command.
  if (typeof name !== 'string' || !name.trim() || name.startsWith('-') || /[\u0000-\u001f]/.test(name)) {
    throw new Error('WCU_HYPERV_VM_REQUIRED: choose a local Hyper-V virtual machine in Computer Use settings.');
  }
  return spawn(powershell, [...scriptArgs, '-Mode', mode, '-Backend', 'HyperV', '-VMName', name], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env,
  });
}

async function probeHyperv(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (process.platform !== 'win32') {
    return attachDiagnostics('hyperv', { ok: true, backend: 'hyperv', available: false, reason: 'platform' }, opts);
  }
  const extra = ['-Mode', 'Probe', '-Backend', 'HyperV'];
  if (validHypervTarget(opts.target)) extra.push('-VMName', opts.target.trim());
  const raw = await runProbe(
    scriptArgs,
    extra,
    'hyperv',
    'Hyper-V availability check timed out.',
    'Could not check Hyper-V availability.',
    'Windows did not return a Hyper-V availability result.',
    opts.env,
  );
  return attachDiagnostics('hyperv', raw, opts);
}

function wsbEnv(env = process.env) {
  if (env.WCU_HOST_NODE || path.basename(process.execPath).toLowerCase() !== 'node.exe') return env;
  return { ...env, WCU_HOST_NODE: process.execPath };
}

function startWsb(mode, _target, env = process.env) {
  if (process.platform !== 'win32') throw new Error('WCU_WSB_UNAVAILABLE: use a native Windows DSH host to run in Windows Sandbox.');
  return spawn(powershell, [...wsbScriptArgs, '-Mode', mode], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: wsbEnv(env),
  });
}

async function probeWsb(envOrOptions = process.env) {
  const isOptionsBag = envOrOptions && typeof envOrOptions === 'object' && (
    'env' in envOrOptions || 'target' in envOrOptions || 'lastError' in envOrOptions ||
    'credentialExists' in envOrOptions || 'dataRoot' in envOrOptions
  );
  const opts = isOptionsBag ? envOrOptions : { env: envOrOptions };
  const effectiveEnv = opts.env ?? process.env;
  if (process.platform !== 'win32') {
    return attachDiagnostics('wsb', { ok: true, backend: 'wsb', available: false, reason: 'platform' }, opts);
  }
  const raw = await runProbe(
    wsbScriptArgs,
    ['-Mode', 'Probe'],
    'wsb',
    'Windows Sandbox availability check timed out.',
    'Could not check Windows Sandbox availability.',
    'Windows did not return a Windows Sandbox availability result.',
    wsbEnv(effectiveEnv),
  );
  return attachDiagnostics('wsb', raw, opts);
}

function startWinrm(mode, target, env = process.env) {
  if (process.platform !== 'win32') throw new Error('WCU_REMOTE_UNAVAILABLE: use a native Windows DSH host to connect to a remote Windows PC.');
  parseRemoteHost(target);
  return spawn(powershell, [...scriptArgs, '-Mode', mode, '-Backend', 'WinRM', '-Target', target.trim()], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env,
  });
}

async function probeWinrm(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (process.platform !== 'win32') {
    return attachDiagnostics('winrm', { ok: true, backend: 'winrm', available: false, reason: 'platform' }, opts);
  }
  const extra = ['-Mode', 'Probe', '-Backend', 'WinRM'];
  if (typeof opts.target === 'string' && opts.target.trim()) {
    try {
      parseRemoteHost(opts.target);
      extra.push('-Target', opts.target.trim());
    } catch {}
  }
  const raw = await runProbe(
    scriptArgs,
    extra,
    'winrm',
    'WinRM availability check timed out.',
    'Could not check WinRM availability.',
    'Windows did not return a WinRM availability result.',
    opts.env,
  );
  return attachDiagnostics('winrm', raw, opts);
}

export const hypervBackend = Object.freeze({
  id: 'hyperv',
  capabilities: Object.freeze({
    isolatedDesktop: true,
    needsSignedInDesktop: true,
    guestNodeMajor: 22,
  }),
  start: startHyperv,
  configure: makeConfigure(startHyperv, 'The Hyper-V connection could not be configured.'),
  probe: probeHyperv,
});

export const wsbBackend = Object.freeze({
  id: 'wsb',
  capabilities: Object.freeze({
    isolatedDesktop: true,
    needsSignedInDesktop: false,
    ephemeral: true,
    requiresHostNode: true,
    guestNodeMajor: 22,
  }),
  start: startWsb,
  configure: makeConfigure(startWsb, 'Windows Sandbox could not be configured.'),
  probe: probeWsb,
});

function startVirtualBox(mode, id, env = process.env) {
  if (process.platform !== 'win32') throw new Error('WCU_VBOX_UNAVAILABLE: use a Windows host for VirtualBox.');
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
    throw new Error('WCU_VBOX_VM_REQUIRED: select a registered VirtualBox VM.');
  }
  return spawn(powershell, [...scriptArgs, '-Mode', mode, '-Backend', 'VirtualBox', '-Target', id], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env,
  });
}

async function probeVirtualBox(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (process.platform !== 'win32') {
    return attachDiagnostics('virtualbox', { ok: true, backend: 'virtualbox', available: false, machines: [] }, opts);
  }
  const extra = ['-Mode', 'Probe', '-Backend', 'VirtualBox'];
  if (typeof opts.target === 'string' && UUID_PATTERN.test(opts.target.trim())) {
    extra.push('-Target', opts.target.trim());
  }
  const raw = await runProbe(
    scriptArgs,
    extra,
    'virtualbox',
    'VirtualBox did not respond in time.',
    'Could not list VirtualBox machines.',
    'VirtualBox returned an invalid machine list.',
    opts.env,
  );
  return attachDiagnostics('virtualbox', raw, opts);
}

export const virtualBoxBackend = Object.freeze({
  id: 'virtualbox',
  capabilities: Object.freeze({ isolatedDesktop: true, needsSignedInDesktop: true, guestNodeMajor: 22 }),
  start: startVirtualBox,
  configure: makeConfigure(startVirtualBox),
  probe: probeVirtualBox,
});

export const winrmBackend = Object.freeze({
  id: 'winrm',
  capabilities: Object.freeze({
    isolatedDesktop: true,
    needsSignedInDesktop: true,
    guestNodeMajor: 22,
    network: true,
  }),
  start: startWinrm,
  configure: makeConfigure(startWinrm, 'The remote Windows connection could not be configured.'),
  probe: probeWinrm,
});

export const VM_BACKENDS = Object.freeze(Object.assign(Object.create(null), {
  hyperv: hypervBackend,
  wsb: wsbBackend,
  virtualbox: virtualBoxBackend,
  winrm: winrmBackend,
}));

export function vmBackend(id = 'hyperv') {
  const backend = typeof id === 'string' && Object.hasOwn(VM_BACKENDS, id) ? VM_BACKENDS[id] : null;
  if (!backend) throw new Error(`WCU_VM_BACKEND_UNKNOWN: unsupported VM backend '${id}'.`);
  return backend;
}

export async function probeVmForDoctor({
  backendId = 'hyperv',
  target = '',
  lastError = '',
  credentialExists,
  env = process.env,
  dataRoot,
} = {}) {
  const backend = vmBackend(backendId);
  const probe = await backend.probe({ target, lastError, credentialExists, env, dataRoot });
  return {
    ok: probe.ok !== false,
    backend: backend.id,
    available: probe.available === true,
    reason: probe.reason ?? null,
    vmConfigured: probe.vmConfigured,
    guestLocked: probe.guestLocked,
    guestLockState: probe.guestLockState,
    guestLockCode: probe.guestLockCode,
    guestLockSource: probe.guestLockSource,
    errorCode: probe.errorCode ?? null,
    vmmsStatus: probe.vmmsStatus,
    trustedHostMatched: probe.trustedHostMatched,
    guestAdditions: probe.guestAdditions,
    diagnostics: probe.diagnostics,
    probe,
  };
}
