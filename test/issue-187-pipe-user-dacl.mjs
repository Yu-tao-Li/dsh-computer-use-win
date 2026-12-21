// Issue #187 regression suite:
// Named-pipe minimal current-user DACL hardening for elevated primary servers
// + Doctor L2 elevated/standard mismatch diagnostics (end-to-end through diagnostics.mjs).
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BrowserLane } from '../mcp/browser.mjs';
import { createExtensionBroker, serveExtension } from '../mcp/browser-extension.mjs';
import { compileWithCsc, cscPath } from '../mcp/browser-extension-install.mjs';
import { browserExtensionDiagnostics, sanitizeBrowserExtensionDiagnostics } from '../mcp/diagnostics.mjs';
import { runFourLayerDoctor } from '../mcp/doctor.mjs';
import { createHostDoctorProbes } from '../mcp/dsh-plugin.mjs';
import { normalizeSettings } from '../mcp/settings.mjs';
import { TakeoverControl } from '../mcp/takeover.mjs';
import { makePrivateTemp } from './private-temp.mjs';

assert.equal(process.platform, 'win32', 'Issue #187 Windows named-pipe DACL suite requires Windows');

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const psExe = path.win32.join(
  process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);
const hardenScript = path.join(repoRoot, 'scripts', 'harden-named-pipe.ps1');
const nodeExe = process.execPath;

const CLIENT_ACCESS_MASK = 0x0012019B;
const FORBIDDEN_USER_ADMIN_BITS = 0x000D0004; // FILE_CREATE_PIPE_INSTANCE | DELETE | WRITE_DAC | WRITE_OWNER
const BROAD_WRITE_BITS = 0x000D0116; // FILE_WRITE_DATA | FILE_CREATE_PIPE_INSTANCE | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES | DELETE | WRITE_DAC | WRITE_OWNER

function buildPs51Env(baseEnv = process.env, overrides = {}) {
  const merged = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value !== undefined && !/^psmodulepath$/i.test(key)) merged[key] = value;
  }
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  const systemRoot = merged.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
  merged.PSModulePath = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  return merged;
}

function runPsFile(scriptPath, args = [], { envOverrides = {}, timeoutMs = 45000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      psExe,
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildPs51Env(process.env, envOverrides),
      },
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { }
      reject(new Error(`PowerShell script timed out after ${timeoutMs}ms: ${path.basename(scriptPath)}`));
    }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ status: code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

function execHardenScript(pipePath, expectedPid, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      psExe,
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', hardenScript, '-PipePath', pipePath, '-ExpectedPid', String(expectedPid)],
      { windowsHide: true, encoding: 'utf8', timeout: 20000, env: buildPs51Env(process.env, envOverrides) },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout;
          error.stderr = stderr;
          return reject(error);
        }
        const lines = String(stdout ?? '').trim().split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        resolve(JSON.parse(lines[lines.length - 1]));
      },
    );
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 10000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(30)) {
    const val = await fn();
    if (val) return val;
  }
  throw new Error('Timed out waiting for condition');
};

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-issue187-'));
makePrivateTemp(root);
const summary = {};
const openServers = [];
let realDeniedHostDir = null;

// Write one shared C# test harness (compiled once into root/probe.dll) for:
// - Inspecting pipe DACL + SACL/MIC without modifying the pipe
// - Adding an explicit Deny ACE on a test pipe
// - Testing a restricted foreign-principal token (without current user access)
// - Spawning genuine Medium Integrity Level (S-1-16-8192) + BA-DENY_ONLY processes via SAFER
const probeCsPath = path.join(root, 'PipeAclTestHarness.cs');
const probeDllPath = path.join(root, 'PipeAclTestHarness.dll');
await writeFile(probeCsPath, `
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

public static class PipeAclTestHarness {
  const uint READ_CONTROL = 0x00020000;
  const uint WRITE_DAC = 0x00040000;
  const uint GENERIC_READ = 0x80000000;
  const uint GENERIC_WRITE = 0x40000000;
  const uint FILE_SHARE_READ = 1;
  const uint FILE_SHARE_WRITE = 2;
  const uint OPEN_EXISTING = 3;
  const uint SECURITY_SQOS_PRESENT = 0x00100000;
  const int SE_KERNEL_OBJECT = 6;
  const uint OWNER_SECURITY_INFORMATION = 0x00000001;
  const uint DACL_SECURITY_INFORMATION = 0x00000004;
  const uint LABEL_SECURITY_INFORMATION = 0x00000010;
  const uint SDDL_REVISION_1 = 1;
  const uint TOKEN_ALL_ACCESS = 0xF01FF;
  const uint DISABLE_MAX_PRIVILEGE = 0x1;
  const int TokenIntegrityLevel = 25;
  const uint SE_GROUP_INTEGRITY = 0x00000020;
  const uint CREATE_NO_WINDOW = 0x08000000;

  [StructLayout(LayoutKind.Sequential)]
  struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }

  [StructLayout(LayoutKind.Sequential)]
  struct TOKEN_MANDATORY_LABEL { public SID_AND_ATTRIBUTES Label; }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb;
    public string lpReserved, lpDesktop, lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread;
    public uint dwProcessId, dwThreadId;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern uint GetSecurityInfo(SafeFileHandle handle, int objectType, uint securityInfo, out IntPtr ppsidOwner, out IntPtr ppsidGroup, out IntPtr ppDacl, out IntPtr ppSacl, out IntPtr ppSecurityDescriptor);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern uint SetSecurityInfo(SafeFileHandle handle, int objectType, uint securityInfo, IntPtr psidOwner, IntPtr psidGroup, IntPtr pDacl, IntPtr pSacl);

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr sd, uint rev, uint secInfo, out IntPtr strSd, out uint strLen);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern uint GetSecurityDescriptorLength(IntPtr pSecurityDescriptor);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr LocalFree(IntPtr hMem);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle);

  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool CreateRestrictedToken(IntPtr existingToken, uint flags, uint disableSidCount, SID_AND_ATTRIBUTES[] sidsToDisable, uint deletePrivCount, IntPtr privsToDelete, uint restrictedSidCount, SID_AND_ATTRIBUTES[] sidsToRestrict, out IntPtr newToken);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool ImpersonateLoggedOnUser(IntPtr hToken);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool RevertToSelf();

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool SaferCreateLevel(uint dwScopeId, uint dwLevelId, uint OpenFlags, out IntPtr pLevelHandle, IntPtr lpReserved);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool SaferComputeTokenFromLevel(IntPtr LevelHandle, IntPtr InAccessToken, out IntPtr OutAccessToken, uint dwFlags, IntPtr lpReserved);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool SaferCloseLevel(IntPtr hLevelHandle);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool SetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, ref TOKEN_MANDATORY_LABEL TokenInformation, int TokenInformationLength);

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessAsUserW(IntPtr hToken, string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr h);

  static string SdToSddl(IntPtr sd, uint flags) {
    IntPtr strPtr; uint strLen;
    if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, SDDL_REVISION_1, flags, out strPtr, out strLen))
      throw new Win32Exception(Marshal.GetLastWin32Error());
    try { return Marshal.PtrToStringUni(strPtr); }
    finally { LocalFree(strPtr); }
  }

  public static string InspectPipeJson(string pipePath) {
    using (var id = WindowsIdentity.GetCurrent())
    using (var h = CreateFileW(pipePath, READ_CONTROL, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, SECURITY_SQOS_PRESENT, IntPtr.Zero)) {
      if (h.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      IntPtr o, g, d, s, sd;
      uint flags = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION;
      uint rc = GetSecurityInfo(h, SE_KERNEL_OBJECT, flags, out o, out g, out d, out s, out sd);
      if (rc != 0) throw new Win32Exception((int)rc);
      try {
        string sddl = SdToSddl(sd, flags);
        string saclSddl = SdToSddl(sd, LABEL_SECURITY_INFORMATION);
        int len = (int)GetSecurityDescriptorLength(sd);
        byte[] raw = new byte[len];
        Marshal.Copy(sd, raw, 0, len);
        var csd = new CommonSecurityDescriptor(false, false, raw, 0);
        var aces = new List<Dictionary<string, object>>();
        if (csd.DiscretionaryAcl != null) {
          for (int i = 0; i < csd.DiscretionaryAcl.Count; i++) {
            var ace = csd.DiscretionaryAcl[i] as CommonAce;
            if (ace == null) continue;
            aces.Add(new Dictionary<string, object> {
              { "sid", ace.SecurityIdentifier.Value },
              { "type", ace.AceType.ToString() },
              { "mask", ace.AccessMask },
              { "inheritOnly", (ace.AceFlags & AceFlags.InheritOnly) != 0 }
            });
          }
        }
        var payload = new Dictionary<string, object> {
          { "currentUserSid", id.User.Value },
          { "sddl", sddl },
          { "saclSddl", saclSddl },
          { "aces", aces }
        };
        return new JavaScriptSerializer().Serialize(payload);
      } finally { LocalFree(sd); }
    }
  }

  public static void InjectCurrentUserDenyWrite(string pipePath) {
    using (var id = WindowsIdentity.GetCurrent())
    using (var h = CreateFileW(pipePath, WRITE_DAC | READ_CONTROL, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, SECURITY_SQOS_PRESENT, IntPtr.Zero)) {
      if (h.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      IntPtr o, g, d, s, sd;
      uint rc = GetSecurityInfo(h, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION, out o, out g, out d, out s, out sd);
      if (rc != 0) throw new Win32Exception((int)rc);
      byte[] raw;
      try {
        int len = (int)GetSecurityDescriptorLength(sd);
        raw = new byte[len];
        Marshal.Copy(sd, raw, 0, len);
      } finally { LocalFree(sd); }
      var csd = new CommonSecurityDescriptor(false, false, raw, 0);
      // Deny FILE_WRITE_DATA (0x2) explicitly for current user
      csd.DiscretionaryAcl.AddAccess(AccessControlType.Deny, id.User, 0x00000002, InheritanceFlags.None, PropagationFlags.None);
      byte[] daclBytes = new byte[csd.DiscretionaryAcl.BinaryLength];
      csd.DiscretionaryAcl.GetBinaryForm(daclBytes, 0);
      GCHandle pin = GCHandle.Alloc(daclBytes, GCHandleType.Pinned);
      try {
        uint setRc = SetSecurityInfo(h, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, pin.AddrOfPinnedObject(), IntPtr.Zero);
        if (setRc != 0) throw new Win32Exception((int)setRc);
      } finally { pin.Free(); }
    }
  }

  // Impersonates a restricted token whose restricting SIDs are ONLY Everyone (S-1-1-0) + Restricted (S-1-5-12),
  // simulating a different non-admin principal lacking current-user SID match.
  public static int TryOpenAsForeignPrincipal(string pipePath) {
    IntPtr curTok = IntPtr.Zero, restTok = IntPtr.Zero;
    GCHandle wdPin = default(GCHandle), rsPin = default(GCHandle);
    try {
      if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, out curTok))
        return -Marshal.GetLastWin32Error();
      var wdSid = new SecurityIdentifier(WellKnownSidType.WorldSid, null);
      var rsSid = new SecurityIdentifier("S-1-5-12");
      byte[] wdBytes = new byte[wdSid.BinaryLength];
      byte[] rsBytes = new byte[rsSid.BinaryLength];
      wdSid.GetBinaryForm(wdBytes, 0);
      rsSid.GetBinaryForm(rsBytes, 0);
      wdPin = GCHandle.Alloc(wdBytes, GCHandleType.Pinned);
      rsPin = GCHandle.Alloc(rsBytes, GCHandleType.Pinned);
      var restrict = new SID_AND_ATTRIBUTES[] {
        new SID_AND_ATTRIBUTES { Sid = wdPin.AddrOfPinnedObject(), Attributes = 0 },
        new SID_AND_ATTRIBUTES { Sid = rsPin.AddrOfPinnedObject(), Attributes = 0 }
      };
      if (!CreateRestrictedToken(curTok, DISABLE_MAX_PRIVILEGE, 0, null, 0, IntPtr.Zero, 2, restrict, out restTok))
        return -Marshal.GetLastWin32Error();
      if (!ImpersonateLoggedOnUser(restTok))
        return -Marshal.GetLastWin32Error();
      try {
        using (var h = CreateFileW(pipePath, GENERIC_READ | GENERIC_WRITE, 0, IntPtr.Zero, OPEN_EXISTING, SECURITY_SQOS_PRESENT, IntPtr.Zero)) {
          if (h.IsInvalid) return Marshal.GetLastWin32Error();
          return 0;
        }
      } finally { RevertToSelf(); }
    } finally {
      if (rsPin.IsAllocated) rsPin.Free();
      if (wdPin.IsAllocated) wdPin.Free();
      if (restTok != IntPtr.Zero) CloseHandle(restTok);
      if (curTok != IntPtr.Zero) CloseHandle(curTok);
    }
  }

  public static int RunMediumProcess(string exePath, string arguments, int timeoutMs) {
    IntPtr saferLevel = IntPtr.Zero, restTok = IntPtr.Zero;
    GCHandle medPin = default(GCHandle);
    try {
      if (!SaferCreateLevel(2, 0x20000, 1, out saferLevel, IntPtr.Zero))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      if (!SaferComputeTokenFromLevel(saferLevel, IntPtr.Zero, out restTok, 0, IntPtr.Zero))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      var medSid = new SecurityIdentifier("S-1-16-8192");
      byte[] medBytes = new byte[medSid.BinaryLength];
      medSid.GetBinaryForm(medBytes, 0);
      medPin = GCHandle.Alloc(medBytes, GCHandleType.Pinned);
      var tml = new TOKEN_MANDATORY_LABEL {
        Label = new SID_AND_ATTRIBUTES { Sid = medPin.AddrOfPinnedObject(), Attributes = SE_GROUP_INTEGRITY }
      };
      if (!SetTokenInformation(restTok, TokenIntegrityLevel, ref tml, Marshal.SizeOf(tml) + medBytes.Length))
        throw new Win32Exception(Marshal.GetLastWin32Error());

      var si = new STARTUPINFO();
      si.cb = Marshal.SizeOf(si);
      var pi = new PROCESS_INFORMATION();
      var cmd = new StringBuilder("\\"" + exePath + "\\" " + arguments);
      if (!CreateProcessAsUserW(restTok, null, cmd, IntPtr.Zero, IntPtr.Zero, false, CREATE_NO_WINDOW, IntPtr.Zero, null, ref si, out pi))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      try {
        WaitForSingleObject(pi.hProcess, (uint)timeoutMs);
        uint exitCode;
        GetExitCodeProcess(pi.hProcess, out exitCode);
        return (int)exitCode;
      } finally {
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
      }
    } finally {
      if (medPin.IsAllocated) medPin.Free();
      if (restTok != IntPtr.Zero) CloseHandle(restTok);
      if (saferLevel != IntPtr.Zero) SaferCloseLevel(saferLevel);
    }
  }
}
`, 'utf8');

const csc = cscPath();
assert.ok(csc, '.NET Framework csc.exe is required for Issue #187 test harness');

// Compile test harness DLL & real C# browser-host.exe once.
await new Promise((resolve, reject) => {
  execFile(
    csc,
    ['/nologo', '/warnaserror', '/codepage:65001', '/target:library', `/out:${probeDllPath}`, '/r:System.dll', '/r:System.Web.Extensions.dll', probeCsPath],
    { windowsHide: true, encoding: 'utf8', timeout: 30000 },
    (err, stdout, stderr) => {
      if (err) return reject(new Error(`csc PipeAclTestHarness failed: ${stdout}\n${stderr}`));
      resolve();
    },
  );
});
const compiledBrowserHostExe = path.join(root, 'browser-host.exe');
await compileWithCsc(path.join(repoRoot, 'extension-host', 'browser-host.cs'), compiledBrowserHostExe);

const psQ = s => `'${String(s).replace(/'/g, "''")}'`;

async function runHarnessPs(body) {
  const scriptFile = path.join(root, `harness-${randomBytes(4).toString('hex')}.ps1`);
  await writeFile(scriptFile, `$ErrorActionPreference = 'Stop'\n[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes(${psQ(probeDllPath)}))\n${body}\n`, 'utf8');
  try {
    const res = await runPsFile(scriptFile);
    assert.equal(res.status, 0, `Harness PS failed (exit=${res.status}): ${res.stderr}\n${res.stdout}`);
    return res.stdout;
  } finally {
    await rm(scriptFile, { force: true }).catch(() => {});
  }
}

async function inspectPipe(pipePath) {
  const out = await runHarnessPs(`Write-Output ([PipeAclTestHarness]::InspectPipeJson(${psQ(pipePath)}))`);
  const lines = out.split(/\r?\n/).filter(Boolean);
  return JSON.parse(lines[lines.length - 1]);
}

async function runMediumProcess(exePath, args, timeoutMs = 20000) {
  const out = await runHarnessPs(`Write-Output ([PipeAclTestHarness]::RunMediumProcess(${psQ(exePath)}, ${psQ(args)}, ${timeoutMs}))`);
  return Number(out.split(/\r?\n/).filter(Boolean).pop());
}

// Check whether current process runs elevated (High IL / BA owner)
const tokenInfoRaw = await runHarnessPs(`
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$p = New-Object Security.Principal.WindowsPrincipal($id)
$isAdmin = $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$ownerDiff = ($id.Owner.Value -cne $id.User.Value)
Write-Output (@{ isAdmin = $isAdmin; ownerDiff = $ownerDiff } | ConvertTo-Json -Compress)
`);
const tokenInfo = JSON.parse(tokenInfoRaw.split(/\r?\n/).filter(Boolean).pop());
const runningElevated = Boolean(tokenInfo.isAdmin || tokenInfo.ownerDiff);
summary.runningElevated = runningElevated;

// Helper driver that runs INSIDE a genuine Medium IL process and drives real host.mjs or browser-host.exe over native-messaging stdio.
const hostDriverPath = path.join(root, 'medium-host-driver.cjs');
await writeFile(hostDriverPath, `
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const [kind, hostDir, outFile, expectMode] = process.argv.slice(2);
const whoamiOut = execFileSync('whoami.exe', ['/groups'], { windowsHide: true, encoding: 'utf8' });
const isMediumIl = /S-1-16-8192/.test(whoamiOut);
const baDenyOnly = /S-1-5-32-544/.test(whoamiOut) && !/S-1-5-32-544[^\\r\\n]*Enabled group/i.test(whoamiOut);

const exe = kind === 'exe' ? path.join(hostDir, 'browser-host.exe') : process.execPath;
const args = kind === 'exe' ? [] : [path.join(hostDir, 'host.mjs')];
const child = spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

const received = [];
let buf = Buffer.alloc(0);
let done = false;
let pingSent = false;
let sawServerMsg = false;

function sendFrame(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  child.stdin.write(Buffer.concat([head, body]));
}

function finish(result) {
  if (done) return;
  done = true;
  try { child.kill(); } catch {}
  let statusJson = null;
  try { statusJson = JSON.parse(fs.readFileSync(path.join(hostDir, 'host-status-edge.json'), 'utf8')); } catch {}
  fs.writeFileSync(outFile, JSON.stringify({ ...result, isMediumIl, baDenyOnly, statusJson, receivedCount: received.length }), 'utf8');
  process.exit(result.ok ? 0 : 1);
}

child.stdout.on('data', chunk => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4) {
    const len = buf.readUInt32LE(0);
    if (buf.length < 4 + len) break;
    const msg = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
    buf = buf.subarray(4 + len);
    received.push(msg);

    if (expectMode === 'connect') {
      if (msg.type === 'state' && msg.state === 'connected' && !pingSent) {
        pingSent = true;
        sendFrame({ id: 101, result: { pongFromMedium: kind } });
      }
      if (msg.id === 202 && msg.method === 'Target.getTargets') {
        sawServerMsg = true;
        finish({ ok: true, connected: true, elevatedReported: received.find(m => m.type === 'state')?.elevated, sawServerMsg });
      }
    } else if (expectMode === 'access_denied') {
      if (msg.type === 'state' && msg.state === 'waiting' && (msg.reason === 'access_denied' || msg.win32Error === 5 || msg.errorCode === 'EACCES' || msg.errorCode === 'EPERM')) {
        finish({ ok: true, denied: true, state: msg });
      }
    } else if (expectMode === 'auth_denied') {
      if (msg.type === 'state' && msg.state === 'waiting' && msg.reason === 'auth_denied') {
        finish({ ok: true, authDenied: true, state: msg });
      }
    }
  }
});

sendFrame({ type: 'extension-hello', id: 'pjibdllmlcihclpkkdagglpoghdnhdoi', product: 'Edg/158.0.0.0' });

setTimeout(() => {
  finish({ ok: false, timedOut: true, lastMessages: received.slice(-5) });
}, 12000);
`, 'utf8');

async function prepareHostDir(name, pipe, secret) {
  const dir = path.join(root, `host-${name}-${randomBytes(3).toString('hex')}`);
  await cp(path.join(repoRoot, 'extension-host'), dir, { recursive: true });
  copyFileSync(compiledBrowserHostExe, path.join(dir, 'browser-host.exe'));
  const secretFile = path.join(dir, 'secret');
  await writeFile(secretFile, secret);
  await writeFile(path.join(dir, 'host-config.json'), JSON.stringify({ pipe, secretFile }));
  return { dir, secretFile };
}

try {
  // =========================================================================
  // 1. Positive control + Elevated Primary -> Genuine Medium IL Node & C# Hosts
  //    (including DACL minimal mask verification, zero WD/AN write, intact MIC,
  //     foreign principal rejection, multi-connect persistence, and bad-secret rejection)
  // =========================================================================
  if (runningElevated) {
    // 1A. Baseline negative control: raw elevated net.createServer without hardening MUST deny Medium IL host
    const rawPipe = `\\\\.\\pipe\\wcu-i187-raw-${randomBytes(5).toString('hex')}`;
    const rawSecret = randomBytes(32);
    const rawHost = await prepareHostDir('raw-deny', rawPipe, rawSecret);
    const rawServer = net.createServer(sock => { sock.on('error', () => {}); sock.end(); });
    openServers.push(rawServer);
    await new Promise((resolve, reject) => rawServer.once('error', reject).listen(rawPipe, resolve));

    const rawOut = path.join(root, 'raw-deny-out.json');
    const rawExit = await runMediumProcess(nodeExe, `"${hostDriverPath}" exe "${rawHost.dir}" "${rawOut}" access_denied`);
    const rawRes = JSON.parse(await readFile(rawOut, 'utf8'));
    assert.equal(rawExit, 0, `Expected Medium IL exe host to observe access_denied on unhardened elevated pipe: ${JSON.stringify(rawRes)}`);
    assert.equal(rawRes.isMediumIl, true, 'Driver process must run at genuine Medium Integrity Level (S-1-16-8192)');
    assert.equal(rawRes.baDenyOnly, true, 'Driver process must have BUILTIN\\Administrators disabled/deny-only');
    assert.equal(rawRes.denied, true, 'Unhardened elevated pipe must deny Medium IL browser-host.exe');
    assert.equal(rawRes.statusJson?.elevated, false, 'Real browser-host.exe must write elevated:false into host-status-edge.json');
    assert.equal(rawRes.statusJson?.stage, 'connect');
    assert.equal(rawRes.statusJson?.reason, 'access_denied');
    assert.equal(rawRes.statusJson?.win32Error, 5);
    rawServer.close();

    // 1B. Hardened elevated serveExtension -> genuine Medium IL Node host.mjs AND C# browser-host.exe
    const pipe = `\\\\.\\pipe\\wcu-i187-elev-${randomBytes(5).toString('hex')}`;
    const secret = randomBytes(32);
    const hostNode = await prepareHostDir('elev-node', pipe, secret);
    const hostExe = await prepareHostDir('elev-exe', pipe, secret);
    const hostBad = await prepareHostDir('elev-badsec', pipe, randomBytes(32));

    const statuses = [];
    const browsers = [];
    const server = serveExtension({
      pipe,
      secretFile: hostNode.secretFile,
      onStatus: st => statuses.push(st),
      onBrowser: info => {
        browsers.push(info);
        info.socket.onmessage = line => {
          const msg = JSON.parse(line);
          if (msg.id === 101) {
            info.socket.send(JSON.stringify({ id: 202, method: 'Target.getTargets' }));
          }
        };
      },
    });
    openServers.push(server);

    await until(() => server.broker.role === 'primary');
    const aclRes = await server.pipeAclReady;
    assert.deepEqual(aclRes, { ok: true, status: 'updated', serverElevated: true }, `Expected elevated primary pipe DACL updated, got ${JSON.stringify(aclRes)}`);
    assert.deepEqual(server.pipeAclState, { ok: true, status: 'updated', serverElevated: true });
    assert.ok(statuses.some(s => s.state === 'pipe_acl' && s.pipeAclStatus === 'updated' && s.serverElevated === true), 'Primary must report pipe_acl fact update');

    // Inspect exact DACL & SACL/MIC
    const info = await inspectPipe(pipe);
    const userAllowAces = info.aces.filter(a => a.sid === info.currentUserSid && a.type === 'AccessAllowed' && !a.inheritOnly);
    assert.ok(userAllowAces.length >= 1, `Current user SID must have explicit Allow ACE: ${JSON.stringify(info.aces)}`);
    let userMask = 0;
    for (const a of userAllowAces) userMask |= a.mask;
    assert.equal((userMask & CLIENT_ACCESS_MASK), CLIENT_ACCESS_MASK, `Current user ACE must cover 0x0012019B, got 0x${userMask.toString(16)}`);
    assert.equal((userMask & FORBIDDEN_USER_ADMIN_BITS), 0, `Current user ACE must NEVER grant FILE_CREATE_PIPE_INSTANCE/DELETE/WRITE_DAC/WRITE_OWNER, got 0x${userMask.toString(16)}`);

    for (const wideSid of ['S-1-1-0', 'S-1-5-7', 'S-1-5-32-545']) {
      const wideWrite = info.aces.filter(a => a.sid === wideSid && a.type === 'AccessAllowed' && (a.mask & BROAD_WRITE_BITS) !== 0);
      assert.equal(wideWrite.length, 0, `Broad principal ${wideSid} must NEVER get write access: ${JSON.stringify(wideWrite)}`);
    }
    assert.equal(info.saclSddl, '', `Pipe MIC/SACL must remain untouched (empty default label), got: ${info.saclSddl}`);

    // Idempotency: re-running harden script on already-hardened pipe must return already_allowed without rewriting
    const secondHarden = await execHardenScript(pipe, process.pid);
    assert.deepEqual(secondHarden, { ok: true, status: 'already_allowed', elevated: true });

    // Foreign restricted principal (Everyone + Restricted, no user SID match) MUST still get Win32 Error 5
    const foreignRc = Number((await runHarnessPs(`Write-Output ([PipeAclTestHarness]::TryOpenAsForeignPrincipal(${psQ(pipe)}))`)).split(/\r?\n/).filter(Boolean).pop());
    assert.equal(foreignRc, 5, `Foreign restricted principal must receive ERROR_ACCESS_DENIED (5), got ${foreignRc}`);

    // Real Medium IL Node host.mjs full mutual HMAC + bidirectional messaging + host-config/secret/status file access
    const nodeOut = path.join(root, 'med-node-out.json');
    const nodeExit = await runMediumProcess(nodeExe, `"${hostDriverPath}" node "${hostNode.dir}" "${nodeOut}" connect`);
    const nodeRes = JSON.parse(await readFile(nodeOut, 'utf8'));
    assert.equal(nodeExit, 0, `Medium IL node host.mjs failed: ${JSON.stringify(nodeRes)}`);
    assert.equal(nodeRes.isMediumIl, true);
    assert.equal(nodeRes.baDenyOnly, true);
    assert.equal(nodeRes.connected, true);
    assert.equal(nodeRes.sawServerMsg, true);
    assert.equal(nodeRes.statusJson?.state, 'connected');
    assert.equal(nodeRes.statusJson?.elevated, false);

    // Real Medium IL compiled C# browser-host.exe full mutual HMAC + bidirectional messaging
    const exeOut = path.join(root, 'med-exe-out.json');
    const exeExit = await runMediumProcess(nodeExe, `"${hostDriverPath}" exe "${hostExe.dir}" "${exeOut}" connect`);
    const exeRes = JSON.parse(await readFile(exeOut, 'utf8'));
    assert.equal(exeExit, 0, `Medium IL C# browser-host.exe failed: ${JSON.stringify(exeRes)}`);
    assert.equal(exeRes.isMediumIl, true);
    assert.equal(exeRes.baDenyOnly, true);
    assert.equal(exeRes.connected, true);
    assert.equal(exeRes.sawServerMsg, true);
    assert.equal(exeRes.statusJson?.state, 'connected');
    assert.equal(exeRes.statusJson?.elevated, false);

    // Bad secret on Medium IL host MUST still be rejected by HMAC (auth_denied)
    const countBeforeBad = browsers.length;
    const badOut = path.join(root, 'med-bad-out.json');
    const badExit = await runMediumProcess(nodeExe, `"${hostDriverPath}" node "${hostBad.dir}" "${badOut}" auth_denied`);
    const badRes = JSON.parse(await readFile(badOut, 'utf8'));
    assert.equal(badExit, 0, `Medium IL bad-secret host must receive auth_denied: ${JSON.stringify(badRes)}`);
    assert.equal(badRes.authDenied, true);
    assert.equal(browsers.length, countBeforeBad, 'Bad-secret client must never invoke onBrowser');

    // Concurrent sequential connections + SDDL persistence check
    const conc = await Promise.all([1, 2, 3].map(() => new Promise((resolve, reject) => {
      const c = net.connect(pipe);
      c.setEncoding('utf8');
      c.once('data', chunk => { c.destroy(); resolve(chunk); });
      c.once('error', reject);
    })));
    assert.equal(conc.length, 3);
    assert.ok(conc.every(chunk => chunk.includes('"challenge"')));
    const infoAfter = await inspectPipe(pipe);
    assert.equal(infoAfter.sddl, info.sddl, 'Pipe SDDL must remain stable across multiple concurrent pipe instances');

    // No duplicate listening event emitted after initial primary listening (prevents overwriting connected state)
    assert.equal(statuses.filter(s => s.state === 'listening').length, 1, `serveExtension must emit listening once per generation, got: ${JSON.stringify(statuses)}`);

    // Save rawHost.dir (which has a real browser-host.exe elevated:false access_denied host-status-edge.json!)
    // for Doctor end-to-end test below.
    realDeniedHostDir = rawHost.dir;
    summary.elevatedToMedium = {
      rawBaselineDeniedWin32: rawRes.statusJson?.win32Error,
      nodeHostMutualHmacOk: true,
      csharpHostMutualHmacOk: true,
      badSecretRejected: true,
      foreignPrincipalDeniedWin32: foreignRc,
      userMaskHex: '0x' + userMask.toString(16),
      saclUntouched: true,
    };
    server.close();

    // 1C. Standard -> Standard (Medium IL server runs harden-named-pipe.ps1 -> already_standard, then Medium IL client connects)
    const stdScript = path.join(root, 'std-to-std.mjs');
    const stdOut = path.join(root, 'std-to-std.json');
    await writeFile(stdScript, `
      import { randomBytes } from 'node:crypto';
      import { writeFileSync } from 'node:fs';
      import { serveExtension } from ${JSON.stringify('file:///' + path.join(repoRoot, 'mcp', 'browser-extension.mjs').replace(/\\/g, '/'))};
      import { handshakeMac } from ${JSON.stringify('file:///' + path.join(repoRoot, 'mcp', 'browser-extension.mjs').replace(/\\/g, '/'))};
      import net from 'node:net';
      const pipe = '\\\\\\\\.\\\\pipe\\\\wcu-i187-std-' + randomBytes(5).toString('hex');
      const secret = randomBytes(32);
      const secretFile = ${JSON.stringify(path.join(root, 'std-secret'))};
      writeFileSync(secretFile, secret);
      let connected = false;
      const srv = serveExtension({ pipe, secretFile, onBrowser: () => { connected = true; } });
      await new Promise(r => srv.once('listening', r));
      const acl = await srv.pipeAclReady;
      await new Promise((resolve, reject) => {
        const c = net.connect(pipe);
        c.setEncoding('utf8');
        const hNonce = randomBytes(32).toString('hex');
        let buf = '';
        c.on('error', reject);
        c.on('data', chunk => {
          buf += chunk;
          for (let i = buf.indexOf('\\n'); i >= 0; i = buf.indexOf('\\n')) {
            const msg = JSON.parse(buf.slice(0, i));
            buf = buf.slice(i + 1);
            if (msg.type === 'challenge') {
              c.write(JSON.stringify({
                type: 'hello', nonce: hNonce, mac: handshakeMac(secret, 'host', msg.nonce, hNonce),
                extension: { id: 'pjibdllmlcihclpkkdagglpoghdnhdoi', version: '0.2.0', tabPolicy: 1 },
              }) + '\\n');
            } else if (msg.type === 'welcome') {
              c.end();
              resolve();
            }
          }
        });
      });
      srv.close();
      writeFileSync(${JSON.stringify(stdOut)}, JSON.stringify({ acl, connected }));
    `, 'utf8');
    const stdExit = await runMediumProcess(nodeExe, `"${stdScript}"`, 20000);
    const stdRes = JSON.parse(await readFile(stdOut, 'utf8'));
    assert.equal(stdExit, 0, `Standard->Standard Medium IL server test failed: ${JSON.stringify(stdRes)}`);
    assert.deepEqual(stdRes.acl, { ok: true, status: 'already_standard', serverElevated: false }, 'Non-elevated server must short-circuit to already_standard without rewriting DACL');
    assert.equal(stdRes.connected, true);
    summary.standardToStandard = stdRes;
  }

  // =========================================================================
  // 2. PID mismatch MUST refuse modification & leave target DACL untouched
  // =========================================================================
  {
    const pipe = `\\\\.\\pipe\\wcu-i187-pid-${randomBytes(5).toString('hex')}`;
    const srv = net.createServer(s => { s.on('error', () => {}); s.end(); });
    openServers.push(srv);
    await new Promise((resolve, reject) => srv.once('error', reject).listen(pipe, resolve));
    const before = await inspectPipe(pipe);
    if (runningElevated) {
      const res = await execHardenScript(pipe, process.pid + 77777);
      assert.deepEqual(res, { ok: false, status: 'degraded', code: 'pid_mismatch', elevated: true });
    } else {
      const res = await execHardenScript(pipe, process.pid + 77777);
      assert.equal(res.status, 'already_standard');
    }
    const after = await inspectPipe(pipe);
    assert.equal(after.sddl, before.sddl, 'Wrong PID must NEVER modify target pipe DACL');
    srv.close();
    summary.pidMismatchRefused = true;
  }

  // =========================================================================
  // 3. Explicit Deny ACE MUST be preserved (never removed or bypassed)
  // =========================================================================
  {
    const pipe = `\\\\.\\pipe\\wcu-i187-deny-${randomBytes(5).toString('hex')}`;
    const srv = net.createServer(s => { s.on('error', () => {}); s.end(); });
    openServers.push(srv);
    await new Promise((resolve, reject) => srv.once('error', reject).listen(pipe, resolve));
    await runHarnessPs(`[PipeAclTestHarness]::InjectCurrentUserDenyWrite(${psQ(pipe)})`);
    const before = await inspectPipe(pipe);
    assert.ok(before.aces.some(a => a.sid === before.currentUserSid && a.type === 'AccessDenied' && (a.mask & 2) !== 0), 'Sanity: Deny ACE must be present');

    if (runningElevated) {
      const res = await execHardenScript(pipe, process.pid);
      assert.deepEqual(res, { ok: false, status: 'degraded', code: 'explicit_deny_preserved', elevated: true });
    }
    const after = await inspectPipe(pipe);
    assert.equal(after.sddl, before.sddl, 'Explicit Deny ACE must remain completely intact');
    srv.close();
    summary.explicitDenyPreserved = true;
  }

  // =========================================================================
  // 4. Precompiled DLL unavailable / integrity check failure MUST degrade cleanly
  //    without runtime compilation or false-claiming hardened success
  // =========================================================================
  {
    const pipe = `\\\\.\\pipe\\wcu-i187-nodll-${randomBytes(5).toString('hex')}`;
    const srv = net.createServer(s => { s.on('error', () => {}); s.end(); });
    openServers.push(srv);
    await new Promise((resolve, reject) => srv.once('error', reject).listen(pipe, resolve));
    const res = await execHardenScript(pipe, process.pid, { WCU_DISABLE_PRECOMPILED: '1' });
    if (runningElevated) {
      assert.deepEqual(res, { ok: false, status: 'degraded', code: 'precompiled_native_unavailable', elevated: true });
    } else {
      assert.deepEqual(res, { ok: true, status: 'already_standard', elevated: false });
    }
    srv.close();
    summary.dllUnavailableDegraded = res;

    // 4B. Synchronous execFile throw (e.g. Node --permission without child-process) MUST degrade cleanly
    //     with zero unhandled rejection and allow server.close(cb) to complete promptly.
    const permScript = path.join(root, 'perm-nospawn.mjs');
    const permFlag = Number(process.versions.node.split('.')[0]) >= 24 ? '--permission' : '--experimental-permission';
    await writeFile(permScript, `
      import { once } from 'node:events';
      import { randomBytes } from 'node:crypto';
      import { serveExtension } from ${JSON.stringify('file:///' + path.join(repoRoot, 'mcp', 'browser-extension.mjs').replace(/\\/g, '/'))};
      const pipe = '\\\\\\\\.\\\\pipe\\\\wcu-i187-perm-' + randomBytes(6).toString('hex');
      const srv = serveExtension({ pipe, secretFile: 'unused', onBrowser: () => {} });
      await once(srv, 'listening');
      const acl = await srv.pipeAclReady;
      const closeDone = await new Promise(resolve => {
        const t = setTimeout(() => resolve(false), 3000);
        srv.close(() => { clearTimeout(t); resolve(true); });
      });
      console.log(JSON.stringify({ acl, closeDone, listening: srv.listening, role: srv.broker.role }));
    `, 'utf8');
    const permRes = await new Promise((resolve, reject) => {
      execFile(
        nodeExe,
        [permFlag, `--allow-fs-read=${repoRoot}`, `--allow-fs-read=${root}`, permScript],
        { windowsHide: true, encoding: 'utf8', timeout: 15000 },
        (err, stdout, stderr) => {
          if (err) return reject(new Error(`--permission child failed: ${err.message}\n${stderr}\n${stdout}`));
          const lines = String(stdout ?? '').trim().split(/\r?\n/).filter(Boolean);
          resolve(JSON.parse(lines[lines.length - 1]));
        },
      );
    });
    assert.deepEqual(permRes.acl, { ok: false, status: 'degraded', code: 'helper_failed' });
    assert.equal(permRes.closeDone, true, 'server.close(cb) must complete after synchronous execFile error');
    assert.equal(permRes.listening, false);
    assert.equal(permRes.role, 'closed');
    summary.syncExecFileThrowDegraded = permRes;
  }

  // =========================================================================
  // 5. Fast close/reopen (both synchronous inside onStatus('listening') AND
  //    mid-flight async abort) MUST never open or modify a same-PID successor pipe
  // =========================================================================
  {
    const secretFile = path.join(root, 'churn-secret');
    await writeFile(secretFile, randomBytes(32));

    // 5A. Synchronous close inside onStatus('listening') -> immediate same-PID net.Server reuse
    const syncPipe = `\\\\.\\pipe\\wcu-i187-sync-reopen-${randomBytes(5).toString('hex')}`;
    let syncSuccessorOpens = 0;
    const syncSuccessor = net.createServer(s => { syncSuccessorOpens++; s.on('error', () => {}); s.end(); });
    openServers.push(syncSuccessor);
    let syncAclAtNotify = null;
    let syncOldSrv;
    const syncReopened = new Promise((resolve, reject) => {
      syncOldSrv = serveExtension({
        pipe: syncPipe,
        secretFile,
        onBrowser: () => {},
        onStatus: st => {
          if (st.state === 'listening') {
            syncAclAtNotify = syncOldSrv.pipeAclReady;
            syncOldSrv.close(() => {
              syncSuccessor.once('error', reject).listen(syncPipe, resolve);
            });
          }
        },
      });
      openServers.push(syncOldSrv);
    });
    await syncReopened;
    const syncOldAcl = await syncAclAtNotify;
    assert.deepEqual(syncOldAcl, { ok: false, status: 'aborted' }, 'Synchronous close in onStatus(listening) must return aborted on captured ready promise');
    assert.equal(await syncOldSrv.pipeAclReady, syncOldAcl);
    assert.equal(syncOldSrv.pipeAclState, null);
    await sleep(300);
    assert.equal(syncSuccessorOpens, 0, 'Same-PID successor pipe must receive 0 connections from synchronously closed generation');
    const syncSuccessorInfo = await inspectPipe(syncPipe);
    if (runningElevated) {
      const userAces = syncSuccessorInfo.aces.filter(a => a.sid === syncSuccessorInfo.currentUserSid && a.type === 'AccessAllowed' && !a.inheritOnly);
      assert.equal(userAces.length, 0, 'Same-PID successor raw elevated pipe DACL must remain untouched');
    }
    syncSuccessor.close();

    // 5B. Mid-flight async close (after microtask spawned helper) -> helper must exit BEFORE pipe release
    const midPipe = `\\\\.\\pipe\\wcu-i187-mid-reopen-${randomBytes(5).toString('hex')}`;
    let midSuccessorOpens = 0;
    const midSuccessor = net.createServer(s => { midSuccessorOpens++; s.on('error', () => {}); s.end(); });
    openServers.push(midSuccessor);
    const statuses1 = [];
    const srv1 = serveExtension({ pipe: midPipe, secretFile, onBrowser: () => {}, onStatus: s => statuses1.push(s) });
    openServers.push(srv1);
    await until(() => srv1.broker.role === 'primary');
    await sleep(25); // allow microtask to spawn the helper child process
    const pending1 = srv1.pipeAclReady;
    await new Promise((resolve, reject) => {
      srv1.close(() => {
        midSuccessor.once('error', reject).listen(midPipe, resolve);
      });
    });
    const res1 = await pending1;
    assert.ok(res1 && (res1.status === 'aborted' || res1.ok === true), `Mid-flight close must settle cleanly, got ${JSON.stringify(res1)}`);
    const statuses1Snapshot = statuses1.length;
    await sleep(300);
    assert.equal(midSuccessorOpens, 0, 'Mid-flight aborted helper must exit before pipe release so same-PID successor sees 0 opens');
    if (runningElevated) {
      const midInfo = await inspectPipe(midPipe);
      const userAces = midInfo.aces.filter(a => a.sid === midInfo.currentUserSid && a.type === 'AccessAllowed' && !a.inheritOnly);
      assert.equal(userAces.length, 0, 'Mid-flight aborted helper must NEVER modify same-PID successor pipe DACL');
    }
    midSuccessor.close();
    assert.equal(statuses1.length, statuses1Snapshot, 'Closed generation must NEVER emit late status updates');

    // 5C. Mid-flight close MUST reject immediate Secondary attach & fire close(cb) promptly
    {
      const racePipe = `\\\\.\\pipe\\wcu-i187-close-sec-${randomBytes(5).toString('hex')}`;
      let secondaryAttaches = 0;
      const closingSrv = serveExtension({
        pipe: racePipe,
        secretFile,
        enableBrokerMux: true,
        onBrowser: () => {},
        onSecondaryAttach: () => { secondaryAttaches++; },
      });
      openServers.push(closingSrv);
      await until(() => closingSrv.broker.role === 'primary');
      await sleep(25); // allow microtask to spawn the helper child process
      let closeCbFired = false;
      const closeDone = new Promise(resolve => {
        closingSrv.close(() => { closeCbFired = true; resolve(); });
      });
      const sec = createExtensionBroker({
        pipePath: racePipe,
        secretFile,
        hostSessionId: 'r2-close-race-secondary',
        secondaryOnly: true,
      });
      let secError = null;
      try {
        await sec.start();
      } catch (err) {
        secError = err;
      } finally {
        await sec.close().catch(() => {});
      }
      assert.ok(secError, 'Secondary attach against a closing primary MUST be rejected');
      await until(() => closeCbFired, 5000);
      await closeDone;
      assert.equal(secondaryAttaches, 0, 'Closed primary must NEVER invoke onSecondaryAttach');
      assert.equal(closingSrv.broker.getSecondaryCount(), 0, 'Closed primary must keep 0 secondary peers');

      // Also verify an already-connected pending-handshake socket (received challenge, never sent hello)
      // is torn down immediately on close() so multiple close(cb) callbacks fire without waiting on the peer.
      const pendPipe = `\\\\.\\pipe\\wcu-i187-close-pend-${randomBytes(5).toString('hex')}`;
      const pendSrv = serveExtension({ pipe: pendPipe, secretFile, onBrowser: () => {} });
      openServers.push(pendSrv);
      await until(() => pendSrv.broker.role === 'primary');
      await sleep(25);
      const idlePeer = net.connect(pendPipe);
      idlePeer.on('error', () => {});
      await new Promise((resolve, reject) => {
        idlePeer.once('data', () => resolve());
        idlePeer.once('error', reject);
      });
      let cb1 = false;
      let cb2 = false;
      pendSrv.close(() => { cb1 = true; });
      pendSrv.close(() => { cb2 = true; });
      await until(() => cb1 && cb2, 5000);
      idlePeer.destroy();
    }

    // 5D. Reopen serveExtension cleanly on a fresh pipe after churn
    const reopenPipe = `\\\\.\\pipe\\wcu-i187-reopen-${randomBytes(5).toString('hex')}`;
    const statuses2 = [];
    const srv2 = serveExtension({ pipe: reopenPipe, secretFile, onBrowser: () => {}, onStatus: s => statuses2.push(s) });
    openServers.push(srv2);
    await until(() => srv2.broker.role === 'primary');
    const res2 = await srv2.pipeAclReady;
    assert.equal(res2.ok, true, `Reopened primary must harden cleanly, got ${JSON.stringify(res2)}`);
    assert.equal(statuses2.filter(s => s.state === 'listening').length, 1);
    srv2.close();
    summary.fastCloseReopen = { syncOldStatus: syncOldAcl.status, midOldStatus: res1.status, secondStatus: res2.status };
  }

  // =========================================================================
  // 6. Doctor end-to-end regression: REAL TakeoverControl.persist + REAL
  //    browser-extension.json + REAL host-status-*.json -> createHostDoctorProbes -> L2
  // =========================================================================
  {
    // 6A. sanitizeBrowserExtensionDiagnostics preserves strict boolean elevated + listener pipeAcl metadata
    const sanBool = sanitizeBrowserExtensionDiagnostics({
      listener: { state: 'listening', role: 'primary', pipeAclStatus: 'degraded', pipeAclCode: 'precompiled_native_unavailable', serverElevated: true, at: '2026-12-17T12:00:00.000Z' },
      hostStatus: { state: 'waiting', stage: 'connect', reason: 'access_denied', errorCode: 'EACCES', win32Error: 5, browser: 'edge', elevated: false, at: '2026-12-17T12:00:00.000Z' },
    });
    assert.equal(sanBool.hostStatus.elevated, false);
    assert.equal(sanBool.listener.serverElevated, true);
    assert.equal(sanBool.listener.pipeAclStatus, 'degraded');
    assert.equal(sanBool.listener.pipeAclCode, 'precompiled_native_unavailable');
    const sanNonBool = sanitizeBrowserExtensionDiagnostics({
      listener: { state: 'listening', role: 'primary', pipeAclStatus: 'bogus', pipeAclCode: 'bad code!', serverElevated: 'true' },
      hostStatus: { state: 'waiting', stage: 'connect', reason: 'access_denied', browser: 'edge', elevated: 'false', at: '2026-12-17T12:00:00.000Z' },
    });
    assert.equal('elevated' in sanNonBool.hostStatus, false, 'Non-boolean host elevated must be dropped');
    assert.equal('serverElevated' in sanNonBool.listener, false, 'Non-boolean listener serverElevated must be dropped');
    assert.equal('pipeAclStatus' in sanNonBool.listener, false);
    assert.equal('pipeAclCode' in sanNonBool.listener, false);

    // 6B. REAL production data path via TakeoverControl.persist + createHostDoctorProbes + disk JSONs
    const probeDir = path.join(root, 'real-doctor-probes');
    await mkdir(probeDir, { recursive: true });
    const runtime = {
      configFile: path.join(probeDir, 'settings.json'),
      stateFile: path.join(probeDir, 'state.json'),
      browserExtension: {
        secretFile: path.join(probeDir, 'secret'),
        stateFile: path.join(probeDir, 'browser-extension.json'),
      },
    };
    await writeFile(runtime.configFile, '{}', 'utf8');
    await writeFile(path.join(probeDir, 'host-config.json'), '{}', 'utf8');
    await writeFile(runtime.browserExtension.secretFile, randomBytes(32));
    const tc = new TakeoverControl({ controlDir: probeDir, stateFile: runtime.stateFile, configFile: runtime.configFile, testMode: true });
    tc.persist('issue187-probe');
    const desired = normalizeSettings({ computerUseEnabled: true, browserEnabled: true, browserExtension: true });
    const fixedNow = Date.now();
    const nowIso = new Date(fixedNow - 2000).toISOString();

    const runRealProbeDoctor = async ({ listenerObj, hostStatusObj, locale = 'zh-CN', now = fixedNow }) => {
      await writeFile(runtime.browserExtension.stateFile, JSON.stringify({ browsers: [], listener: listenerObj }), 'utf8');
      await writeFile(path.join(probeDir, 'host-status-edge.json'), JSON.stringify(hostStatusObj), 'utf8');
      const probes = createHostDoctorProbes({
        root: probeDir,
        runtime,
        getDesired: () => desired,
        getBridgeDiag: () => ({ registeredToolCount: 26 }),
        getConnection: () => ({}),
        getSelectionPending: () => 0,
        getExtensionHostResult: () => null,
      });
      const desktopBackend = await probes.desktopBackend();
      const extensionPipe = await probes.extensionPipe();
      return runFourLayerDoctor(
        {
          desktopBackend,
          extensionPipe,
          extensionConnection: { enabled: true, connected: false, connectedBrowsers: [] },
          targetProbe: { ok: true, activeTabs: 0 },
        },
        { locale, now: () => now, deps: { skipDefaultNativeCheck: true } },
      );
    };

    const baseDeniedHost = realDeniedHostDir
      ? JSON.parse(await readFile(path.join(realDeniedHostDir, 'host-status-edge.json'), 'utf8'))
      : { at: nowIso, host: 'exe', pid: 4242, browser: 'edge', state: 'waiting', stage: 'connect', reason: 'access_denied', errorCode: 'EACCES', win32Error: 5, elevated: false };

    // Real 6B-0: Live BrowserLane (auto-starts serveExtension) -> browser-extension.json -> createHostDoctorProbes -> Doctor L2
    {
      const livePipe = `\\\\.\\pipe\\wcu-i187-lane-${randomBytes(5).toString('hex')}`;
      const prevDisablePrecompiled = process.env.WCU_DISABLE_PRECOMPILED;
      process.env.WCU_DISABLE_PRECOMPILED = '1';
      let lane = null;
      try {
        lane = new BrowserLane({
          enableBrokerMux: false,
          env: {
            ...process.env,
            WCU_BROWSER_PROFILE: path.join(probeDir, 'agent-browser'),
            WCU_BROWSER_EXTENSION_PIPE: livePipe,
            WCU_BROWSER_EXTENSION_SECRET_FILE: runtime.browserExtension.secretFile,
            WCU_BROWSER_EXTENSION_STATE_FILE: runtime.browserExtension.stateFile,
          },
        });
        await until(() => lane.extensionServer?.broker?.role === 'primary');
        openServers.push(lane.extensionServer);
        await lane.extensionServer.pipeAclReady;
        const persisted = JSON.parse(await readFile(runtime.browserExtension.stateFile, 'utf8'));
        assert.equal(persisted.listener?.state, 'listening');
        assert.equal(persisted.listener?.role, 'primary');
        assert.equal(persisted.listener?.serverElevated, runningElevated);
        if (runningElevated) {
          assert.equal(persisted.listener?.pipeAclStatus, 'degraded');
          assert.equal(persisted.listener?.pipeAclCode, 'precompiled_native_unavailable');
          await writeFile(path.join(probeDir, 'host-status-edge.json'), JSON.stringify({ ...baseDeniedHost, elevated: false, at: nowIso }), 'utf8');
          const liveProbes = createHostDoctorProbes({
            root: probeDir,
            runtime,
            getDesired: () => desired,
            getBridgeDiag: () => ({ registeredToolCount: 26 }),
            getConnection: () => ({}),
            getSelectionPending: () => 0,
            getExtensionHostResult: () => null,
          });
          const liveDoc = await runFourLayerDoctor(
            {
              desktopBackend: await liveProbes.desktopBackend(),
              extensionPipe: await liveProbes.extensionPipe(),
              extensionConnection: { enabled: true, connected: false, connectedBrowsers: [] },
              targetProbe: { ok: true, activeTabs: 0 },
            },
            { locale: 'zh-CN', now: () => fixedNow, deps: { skipDefaultNativeCheck: true } },
          );
          assert.equal(liveDoc.layers[1].code, 'PIPE_ACCESS_DENIED');
          assert.equal(liveDoc.layers[1].facts.privilegeMismatchSuspected, true);
          assert.equal(liveDoc.layers[1].facts.serverElevated, true);
          assert.equal(liveDoc.layers[1].facts.pipeAclStatus, 'degraded');
          assert.equal(liveDoc.layers[1].facts.pipeAclCode, 'precompiled_native_unavailable');
        }
      } finally {
        if (prevDisablePrecompiled === undefined) delete process.env.WCU_DISABLE_PRECOMPILED;
        else process.env.WCU_DISABLE_PRECOMPILED = prevDisablePrecompiled;
        if (lane) {
          lane._closing = true;
          lane.extensionServer?.close();
        }
      }
    }

    // Real Guard A: state.json omits elevated & listener omits serverElevated -> unknown serverElevated (null) MUST NOT falsely match
    const docUnknownHostFalse = await runRealProbeDoctor({
      listenerObj: { state: 'listening', role: 'primary', at: nowIso },
      hostStatusObj: { ...baseDeniedHost, elevated: false, at: nowIso },
    });
    assert.equal(docUnknownHostFalse.layers[1].code, 'PIPE_ACCESS_DENIED');
    assert.equal(docUnknownHostFalse.layers[1].facts.serverElevated, undefined);
    assert.equal(docUnknownHostFalse.layers[1].facts.privilegeMismatchSuspected, undefined);

    // Real Guard B: unknown serverElevated + elevated host (true) MUST NOT falsely claim mismatch using L1 default false!
    const docUnknownHostTrue = await runRealProbeDoctor({
      listenerObj: { state: 'listening', role: 'primary', at: nowIso },
      hostStatusObj: { ...baseDeniedHost, elevated: true, at: nowIso },
    });
    assert.equal(docUnknownHostTrue.layers[1].code, 'PIPE_ACCESS_DENIED');
    assert.equal(docUnknownHostTrue.layers[1].facts.privilegeMismatchSuspected, undefined);

    // Real Positive (zh + en): confirmed primary serverElevated:true + degraded pipeAcl written to browser-extension.json
    const docRealPosZh = await runRealProbeDoctor({
      locale: 'zh-CN',
      listenerObj: { state: 'listening', role: 'primary', pipeAclStatus: 'degraded', pipeAclCode: 'precompiled_native_unavailable', serverElevated: true, at: nowIso },
      hostStatusObj: { ...baseDeniedHost, elevated: false, at: nowIso },
    });
    assert.equal(docRealPosZh.layers[1].code, 'PIPE_ACCESS_DENIED');
    assert.equal(docRealPosZh.layers[1].facts.privilegeMismatchSuspected, true);
    assert.equal(docRealPosZh.layers[1].facts.serverElevated, true);
    assert.equal(docRealPosZh.layers[1].facts.hostElevated, false);
    assert.equal(docRealPosZh.layers[1].facts.pipeAclStatus, 'degraded');
    assert.equal(docRealPosZh.layers[1].facts.pipeAclCode, 'precompiled_native_unavailable');
    assert.match(docRealPosZh.layers[1].detail, /客户端与浏览器可能使用了不同的权限级别运行/);
    assert.match(docRealPosZh.layers[1].detail, /退出.*管理员/);
    assert.doesNotMatch(docRealPosZh.layers[1].detail, /S-1-5-|deny-only/i);

    const docRealPosEn = await runRealProbeDoctor({
      locale: 'en',
      listenerObj: { state: 'listening', role: 'primary', pipeAclStatus: 'degraded', pipeAclCode: 'precompiled_native_unavailable', serverElevated: true, at: nowIso },
      hostStatusObj: { ...baseDeniedHost, elevated: false, at: nowIso },
    });
    assert.equal(docRealPosEn.layers[1].code, 'PIPE_ACCESS_DENIED');
    assert.equal(docRealPosEn.layers[1].facts.privilegeMismatchSuspected, true);
    assert.match(docRealPosEn.layers[1].detail, /running at different privilege levels/i);
    assert.match(docRealPosEn.layers[1].detail, /Quit any administrator client processes.*restart both the browser and client/i);

    // Real Guard C: stale timestamp (>5 min) must NOT claim privilege mismatch
    const docStale = await runRealProbeDoctor({
      listenerObj: { state: 'listening', role: 'primary', serverElevated: true, at: nowIso },
      hostStatusObj: { ...baseDeniedHost, elevated: false, at: new Date(fixedNow - 10 * 60 * 1000).toISOString() },
    });
    assert.equal(docStale.layers[1].code, 'PIPE_ACCESS_DENIED');
    assert.equal(docStale.layers[1].facts.privilegeMismatchSuspected, undefined);

    // Real Guard D: secondary broker role must NOT claim L1/local listener is the pipe primary
    const docSecondary = await runRealProbeDoctor({
      listenerObj: { state: 'connected', role: 'secondary', serverElevated: true, at: nowIso },
      hostStatusObj: { ...baseDeniedHost, elevated: false, at: nowIso },
    });
    assert.equal(docSecondary.layers[1].code, 'PIPE_ACCESS_DENIED');
    assert.equal(docSecondary.layers[1].facts.privilegeMismatchSuspected, undefined);

    // Real Guard E: stage !== 'connect' (e.g. secret) must NOT claim privilege mismatch
    const docSecretStage = await runRealProbeDoctor({
      listenerObj: { state: 'listening', role: 'primary', serverElevated: true, at: nowIso },
      hostStatusObj: { ...baseDeniedHost, stage: 'secret', elevated: false, at: nowIso },
    });
    assert.equal(docSecretStage.layers[1].facts.privilegeMismatchSuspected, undefined);

    // Real Guard F: same confirmed privilege level (both false) must NOT claim privilege mismatch
    const docSamePriv = await runRealProbeDoctor({
      listenerObj: { state: 'listening', role: 'primary', serverElevated: false, at: nowIso },
      hostStatusObj: { ...baseDeniedHost, elevated: false, at: nowIso },
    });
    assert.equal(docSamePriv.layers[1].code, 'PIPE_ACCESS_DENIED');
    assert.equal(docSamePriv.layers[1].facts.privilegeMismatchSuspected, undefined);

    // Real Guard G: same browser already connected must NOT claim privilege mismatch
    const extDiagAlready = browserExtensionDiagnostics({ hostDir: probeDir, stateFile: runtime.browserExtension.stateFile, now: fixedNow });
    const docAlreadyConn = await runFourLayerDoctor(
      {
        desktopBackend: { bridgeState: 'connected', registeredTools: 26 },
        extensionPipe: {
          enabled: true,
          connected: true,
          connectedBrowsers: [{ app: 'edge', extensionVersion: '0.2.0' }],
          listener: { state: 'listening', role: 'primary', serverElevated: true, at: nowIso },
          hostStatus: { ...extDiagAlready.hostStatus, elevated: false, at: nowIso },
          secretReadable: true,
          configReadable: true,
        },
        extensionConnection: { enabled: true, connected: true, connectedBrowsers: [{ app: 'edge', extensionVersion: '0.2.0' }] },
        targetProbe: { ok: true, activeTabs: 0 },
      },
      { locale: 'zh-CN', now: () => fixedNow, deps: { skipDefaultNativeCheck: true } },
    );
    assert.equal(docAlreadyConn.layers[1].facts.privilegeMismatchSuspected, undefined);

    summary.doctorMismatchGuards = true;
  }

  console.log(JSON.stringify({ passed: true, suite: 'issue-187-pipe-user-dacl', ...summary }));
} finally {
  for (const s of openServers) {
    try { s.close(); } catch { }
  }
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
