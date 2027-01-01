// Wave 6 Soak, Chaos & Real-UX Telemetry Foundation
// Zero third-party dependencies; pure Node.js ESM + hidden PowerShell/Win32 P/Invoke snapshots.
//
// Capabilities:
//   - Single-process & full descendant process-tree metrics via Win32 Toolhelp32 + GetGuiResources:
//       rssMb, privateMb, peakRssMb, handleCount, gdiObjects, userObjects, childCount
//   - One-shot hidden snapshot API (`sampleProcessTree`, `sampleProcess`) and reusable
//     persistent hidden sampler (`createProcessTreeSampler`) with zero console window flash
//   - Statistical aggregators: p50/p95/p99/max latency, OLS + Theil-Sen robust memory
//     growth slope (MB/100ops & MB/min), tail median delta (Q4 - Q2), and strict 4D
//     resource budget evaluation/assertions with zero silent exemptions
//   - Orphan process detection & cleanup (`findOrphanProcesses`, `assertNoOrphanProcesses`,
//     `createProcessGuard`, `killProcessTree`)
//   - Deterministic condition polling (`waitUntil`) with rich failure diagnostics

import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const DEFAULT_POWERSHELL = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const BYTES_PER_MB = 1024 * 1024;
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * Resolves the short HEAD git SHA for structured Wave 6/7 telemetry reports.
 */
export function resolveGitSha(cwd = DEFAULT_REPO_ROOT) {
  try {
    const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return String(out || '').trim() || null;
  } catch {
    return null;
  }
}

function round2(n) {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function round4(n) {
  return Number.isFinite(n) ? Number(n.toFixed(4)) : 0;
}

function toEncodedCommand(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function normalizePid(target) {
  if (typeof target === 'number' && Number.isInteger(target) && target > 0) return target;
  if (target && typeof target === 'object' && Number.isInteger(target.pid) && target.pid > 0) return target.pid;
  return null;
}

function normalizePidList(input) {
  const raw = Array.isArray(input) ? input : [input];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const pid = normalizePid(item);
    if (pid !== null && !seen.has(pid)) {
      seen.add(pid);
      out.push(pid);
    }
  }
  return out;
}

/**
 * Scales a timeout / budget according to WCU_TEST_TIMEOUT_SCALE (>= 1).
 */
export function scaleTimeout(ms, { min = 0, max = Infinity } = {}) {
  const raw = Number(process.env.WCU_TEST_TIMEOUT_SCALE);
  const factor = Number.isFinite(raw) && raw >= 1 ? raw : 1;
  const scaled = Math.round(ms * factor);
  return Math.min(max, Math.max(min, scaled));
}

/**
 * Non-destructive check for whether a PID currently exists.
 */
export function isProcessAlive(pid) {
  const p = normalizePid(pid);
  if (p === null) return false;
  try {
    process.kill(p, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Deterministic polling helper with rich timeout diagnostics.
 * Resolves with the first truthy return value of `fn()`.
 */
export async function waitUntil(
  fn,
  {
    timeoutMs = 10000,
    intervalMs = 25,
    label = 'condition',
    describe = null,
    ignoreErrors = false,
  } = {},
) {
  if (typeof fn !== 'function') {
    throw new TypeError('waitUntil requires a predicate function');
  }
  const budgetMs = Math.max(1, Number(timeoutMs) || 10000);
  const pollMs = Math.max(5, Number(intervalMs) || 25);
  const startedAt = performance.now();
  const deadline = startedAt + budgetMs;
  let attempts = 0;
  let lastValue;
  let lastError = null;

  while (true) {
    attempts += 1;
    try {
      const value = await fn();
      lastValue = value;
      lastError = null;
      if (value) return value;
    } catch (err) {
      if (!ignoreErrors) throw err;
      lastError = err;
    }

    const now = performance.now();
    if (now >= deadline) {
      const elapsedMs = Math.round(now - startedAt);
      let extra = '';
      if (typeof describe === 'function') {
        try {
          const info = await describe();
          if (info !== undefined) {
            extra = `; state=${typeof info === 'string' ? info : JSON.stringify(info)}`;
          }
        } catch (descErr) {
          extra = `; describeError=${descErr?.message || String(descErr)}`;
        }
      }
      const errPart = lastError ? `; lastError=${lastError?.message || String(lastError)}` : '';
      const valPart = lastError ? '' : `; lastValue=${JSON.stringify(lastValue)}`;
      const timeoutErr = new Error(
        `waitUntil("${label}") timed out after ${elapsedMs}ms (budget=${budgetMs}ms, attempts=${attempts}${valPart}${errPart}${extra})`,
      );
      timeoutErr.code = 'WAIT_UNTIL_TIMEOUT';
      timeoutErr.details = { label, elapsedMs, budgetMs, attempts, lastValue, lastError: lastError?.message || null };
      throw timeoutErr;
    }

    await delay(Math.min(pollMs, Math.max(1, Math.ceil(deadline - now))));
  }
}

// ============================================================================
// Win32 Native Telemetry C# Engine (Compiled once per hidden PowerShell process)
// ============================================================================
const WIN32_TELEMETRY_CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class WcuWave6Telemetry {
  private const uint TH32CS_SNAPPROCESS = 0x00000002;
  private const uint PROCESS_QUERY_INFORMATION = 0x0400;
  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  private const uint GR_GDIOBJECTS = 0;
  private const uint GR_USEROBJECTS = 1;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct PROCESSENTRY32W {
    public uint dwSize;
    public uint cntUsage;
    public uint th32ProcessID;
    public IntPtr th32DefaultHeapID;
    public uint th32ModuleID;
    public uint cntThreads;
    public uint th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
    public string szExeFile;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern uint GetGuiResources(IntPtr hProcess, uint uiFlags);

  private sealed class RawProc {
    public int Pid;
    public int ParentPid;
    public string Name;
  }

  private sealed class SampledProc {
    public int Pid;
    public int ParentPid;
    public string Name;
    public bool IsRoot;
    public long WorkingSet;
    public long PrivateBytes;
    public long PeakWorkingSet;
    public int HandleCount;
    public long GdiObjects;
    public long UserObjects;
  }

  private static string EscapeJson(string s) {
    if (s == null) return "";
    var sb = new StringBuilder(s.Length + 8);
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
    return sb.ToString();
  }

  private static List<RawProc> SnapshotRawProcesses() {
    var list = new List<RawProc>(256);
    IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return list;
    try {
      var entry = new PROCESSENTRY32W();
      entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
      if (Process32FirstW(snap, ref entry)) {
        do {
          list.Add(new RawProc {
            Pid = unchecked((int)entry.th32ProcessID),
            ParentPid = unchecked((int)entry.th32ParentProcessID),
            Name = entry.szExeFile ?? ""
          });
        } while (Process32NextW(snap, ref entry));
      }
    } finally {
      CloseHandle(snap);
    }
    return list;
  }

  private static long TryGetStartTicksUtc(int pid) {
    try {
      using (var p = Process.GetProcessById(pid)) {
        return p.StartTime.ToUniversalTime().Ticks;
      }
    } catch {
      return 0;
    }
  }

  private static void ReadGuiResources(int pid, out long gdi, out long user) {
    gdi = 0;
    user = 0;
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, unchecked((uint)pid));
    if (h == IntPtr.Zero) {
      h = OpenProcess(PROCESS_QUERY_INFORMATION, false, unchecked((uint)pid));
    }
    if (h == IntPtr.Zero) return;
    try {
      uint g = GetGuiResources(h, GR_GDIOBJECTS);
      uint u = GetGuiResources(h, GR_USEROBJECTS);
      if (g == 0 && u == 0 && Marshal.GetLastWin32Error() != 0) {
        IntPtr hFull = OpenProcess(PROCESS_QUERY_INFORMATION, false, unchecked((uint)pid));
        if (hFull != IntPtr.Zero) {
          try {
            g = GetGuiResources(hFull, GR_GDIOBJECTS);
            u = GetGuiResources(hFull, GR_USEROBJECTS);
          } finally {
            CloseHandle(hFull);
          }
        }
      }
      gdi = g;
      user = u;
    } finally {
      CloseHandle(h);
    }
  }

  private static SampledProc ReadMetrics(RawProc raw, bool isRoot) {
    long ws = 0;
    long priv = 0;
    long peakWs = 0;
    int handles = 0;
    long gdi = 0;
    long user = 0;
    try {
      using (var proc = Process.GetProcessById(raw.Pid)) {
        proc.Refresh();
        ws = proc.WorkingSet64;
        priv = proc.PrivateMemorySize64;
        peakWs = proc.PeakWorkingSet64;
        handles = proc.HandleCount;
      }
    } catch {
      return null;
    }
    ReadGuiResources(raw.Pid, out gdi, out user);
    return new SampledProc {
      Pid = raw.Pid,
      ParentPid = raw.ParentPid,
      Name = raw.Name,
      IsRoot = isRoot,
      WorkingSet = ws,
      PrivateBytes = priv,
      PeakWorkingSet = peakWs,
      HandleCount = handles,
      GdiObjects = gdi,
      UserObjects = user
    };
  }

  public static string SampleTreeJson(int[] rootPids, int[] excludePids, bool includeChildren, long minStartUnixMs) {
    var all = SnapshotRawProcesses();
    var byPid = new Dictionary<int, RawProc>(all.Count);
    var childrenByParent = new Dictionary<int, List<RawProc>>(all.Count);
    foreach (var r in all) {
      byPid[r.Pid] = r;
      List<RawProc> kids;
      if (!childrenByParent.TryGetValue(r.ParentPid, out kids)) {
        kids = new List<RawProc>();
        childrenByParent[r.ParentPid] = kids;
      }
      kids.Add(r);
    }

    var excluded = new HashSet<int>();
    if (excludePids != null) {
      foreach (int ep in excludePids) excluded.Add(ep);
    }

    var rootSet = new HashSet<int>();
    var visited = new HashSet<int>();
    var ordered = new List<RawProc>();
    var queue = new Queue<int>();
    var startCache = new Dictionary<int, long>();

    long epochTicks = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).Ticks;
    long minStartTicks = minStartUnixMs > 0 ? epochTicks + (minStartUnixMs - 2000L) * TimeSpan.TicksPerMillisecond : 0;

    if (rootPids != null) {
      foreach (int rp in rootPids) {
        if (rp <= 0 || excluded.Contains(rp)) continue;
        rootSet.Add(rp);
        if (visited.Add(rp)) {
          queue.Enqueue(rp);
          RawProc rawRoot;
          if (byPid.TryGetValue(rp, out rawRoot)) {
            ordered.Add(rawRoot);
            startCache[rp] = TryGetStartTicksUtc(rp);
          }
        }
      }
    }

    if (includeChildren) {
      while (queue.Count > 0) {
        int curPid = queue.Dequeue();
        List<RawProc> kids;
        if (!childrenByParent.TryGetValue(curPid, out kids)) continue;
        long parentStart = 0;
        startCache.TryGetValue(curPid, out parentStart);
        foreach (var kid in kids) {
          if (kid.Pid <= 0 || excluded.Contains(kid.Pid)) continue;
          if (!visited.Add(kid.Pid)) continue;
          long kidStart = TryGetStartTicksUtc(kid.Pid);
          // Guard against Windows PID reuse causing false parent-child edges.
          if (parentStart > 0 && kidStart > 0 && kidStart + (2L * TimeSpan.TicksPerSecond) < parentStart) {
            continue;
          }
          if (parentStart == 0 && minStartTicks > 0 && kidStart > 0 && kidStart < minStartTicks) {
            continue;
          }
          startCache[kid.Pid] = kidStart;
          ordered.Add(kid);
          queue.Enqueue(kid.Pid);
        }
      }
    }

    var sampled = new List<SampledProc>(ordered.Count);
    foreach (var raw in ordered) {
      var m = ReadMetrics(raw, rootSet.Contains(raw.Pid));
      if (m != null) sampled.Add(m);
    }

    long nowMs = (DateTime.UtcNow.Ticks - epochTicks) / TimeSpan.TicksPerMillisecond;
    var sb = new StringBuilder(512 + sampled.Count * 180);
    sb.Append("{\"timestampMs\":").Append(nowMs).Append(",\"processes\":[");
    for (int i = 0; i < sampled.Count; i++) {
      var p = sampled[i];
      if (i > 0) sb.Append(',');
      sb.Append("{\"pid\":").Append(p.Pid)
        .Append(",\"parentPid\":").Append(p.ParentPid)
        .Append(",\"name\":\"").Append(EscapeJson(p.Name)).Append('"')
        .Append(",\"isRoot\":").Append(p.IsRoot ? "true" : "false")
        .Append(",\"workingSetBytes\":").Append(p.WorkingSet)
        .Append(",\"privateBytes\":").Append(p.PrivateBytes)
        .Append(",\"peakWorkingSetBytes\":").Append(p.PeakWorkingSet)
        .Append(",\"handleCount\":").Append(p.HandleCount)
        .Append(",\"gdiObjects\":").Append(p.GdiObjects)
        .Append(",\"userObjects\":").Append(p.UserObjects)
        .Append('}');
    }
    sb.Append("]}");
    return sb.ToString();
  }
}
`;

function buildSamplerBootstrapScript({ oneshot = false, rootPids = [], excludePids = [], includeChildren = true, minStartUnixMs = 0 } = {}) {
  const setup = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    `Add-Type -TypeDefinition @'\n${WIN32_TELEMETRY_CSHARP}\n'@`,
  ];

  if (oneshot) {
    const rootsLiteral = rootPids.length ? `@(${rootPids.join(',')})` : '@()';
    const exclLiteral = excludePids.length ? `@(${excludePids.join(',')})` : '@()';
    setup.push(
      `$excl = [int[]]@(${excludePids.length ? `${excludePids.join(',')},` : ''}$PID)`,
      `$json = [WcuWave6Telemetry]::SampleTreeJson([int[]]${rootsLiteral}, $excl, $${includeChildren ? 'true' : 'false'}, [long]${Math.max(0, Math.floor(minStartUnixMs || 0))})`,
      '[Console]::WriteLine($json)',
    );
    return setup.join('\n');
  }

  setup.push(
    'while ($null -ne ($line = [Console]::In.ReadLine())) {',
    '  $trimmed = $line.Trim()',
    '  if (-not $trimmed) { continue }',
    '  $reqId = 0',
    '  try {',
    '    $req = $trimmed | ConvertFrom-Json',
    '    if ($null -ne $req.id) { $reqId = [int]$req.id }',
    '    $op = [string]$req.op',
    "    if ($op -eq 'quit') {",
    `      [Console]::WriteLine(('{"id":' + $reqId + ',"ok":true,"bye":true}'))`,
    '      break',
    '    }',
    "    if ($op -eq 'ping') {",
    `      [Console]::WriteLine(('{"id":' + $reqId + ',"ok":true,"samplerPid":' + $PID + '}'))`,
    '      continue',
    '    }',
    '    [int[]]$roots = @()',
    '    if ($null -ne $req.pids) { $roots = [int[]]@($req.pids) }',
    '    [int[]]$excl = @()',
    '    if ($null -ne $req.excludePids) { $excl = [int[]]@($req.excludePids) }',
    '    if ($req.excludeSampler -ne $false) { $excl = [int[]]@($excl + $PID) }',
    '    $incKids = ($req.includeChildren -ne $false)',
    '    $minStart = if ($null -ne $req.minStartUnixMs) { [long]$req.minStartUnixMs } else { [long]0 }',
    '    $dataJson = [WcuWave6Telemetry]::SampleTreeJson($roots, $excl, $incKids, $minStart)',
    `    [Console]::WriteLine(('{"id":' + $reqId + ',"ok":true,"samplerPid":' + $PID + ',"data":' + $dataJson + '}'))`,
    '  } catch {',
    '    $errObj = @{ id = $reqId; ok = $false; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress',
    '    [Console]::WriteLine($errObj)',
    '  }',
    '}',
  );
  return setup.join('\n');
}

function aggregateTreeSnapshot(raw, rootPids) {
  const rootSet = new Set(rootPids);
  const rawList = Array.isArray(raw?.processes) ? raw.processes : [];
  let totalWs = 0;
  let totalPriv = 0;
  let totalPeakWs = 0;
  let totalHandles = 0;
  let totalGdi = 0;
  let totalUser = 0;

  let rootWs = 0;
  let rootPriv = 0;
  let rootPeakWs = 0;
  let rootHandles = 0;
  let rootGdi = 0;
  let rootUser = 0;

  const aliveRootPids = [];
  const descendantPids = [];
  const pids = [];
  const processes = [];

  for (const item of rawList) {
    const pid = Number(item.pid);
    const parentPid = Number(item.parentPid) || 0;
    const isRoot = Boolean(item.isRoot || rootSet.has(pid));
    const ws = Number(item.workingSetBytes) || 0;
    const priv = Number(item.privateBytes) || 0;
    const peakWs = Number(item.peakWorkingSetBytes) || 0;
    const handles = Number(item.handleCount) || 0;
    const gdi = Number(item.gdiObjects) || 0;
    const user = Number(item.userObjects) || 0;

    totalWs += ws;
    totalPriv += priv;
    totalPeakWs += peakWs;
    totalHandles += handles;
    totalGdi += gdi;
    totalUser += user;

    pids.push(pid);
    if (isRoot) {
      aliveRootPids.push(pid);
      rootWs += ws;
      rootPriv += priv;
      rootPeakWs += peakWs;
      rootHandles += handles;
      rootGdi += gdi;
      rootUser += user;
    } else {
      descendantPids.push(pid);
    }

    processes.push({
      pid,
      parentPid,
      name: String(item.name || ''),
      isRoot,
      rssMb: round2(ws / BYTES_PER_MB),
      privateMb: round2(priv / BYTES_PER_MB),
      peakRssMb: round2(peakWs / BYTES_PER_MB),
      handleCount: handles,
      gdiObjects: gdi,
      userObjects: user,
    });
  }

  return {
    timestampMs: Number(raw?.timestampMs) || Date.now(),
    rootPids: [...rootPids],
    aliveRootPids,
    alive: pids.length > 0,
    pids,
    descendantPids,
    processCount: processes.length,
    childCount: descendantPids.length,
    rssMb: round2(totalWs / BYTES_PER_MB),
    privateMb: round2(totalPriv / BYTES_PER_MB),
    peakRssMb: round2(totalPeakWs / BYTES_PER_MB),
    handleCount: totalHandles,
    gdiObjects: totalGdi,
    userObjects: totalUser,
    root: {
      rssMb: round2(rootWs / BYTES_PER_MB),
      privateMb: round2(rootPriv / BYTES_PER_MB),
      peakRssMb: round2(rootPeakWs / BYTES_PER_MB),
      handleCount: rootHandles,
      gdiObjects: rootGdi,
      userObjects: rootUser,
    },
    processes,
  };
}

function emptyTreeSnapshot(rootPids) {
  return aggregateTreeSnapshot({ timestampMs: Date.now(), processes: [] }, rootPids);
}

/**
 * Kills a process and its entire descendant tree on Windows via hidden `taskkill /PID /T /F`
 * (zero console window flash), then waits until the tree is confirmed gone.
 */
export async function killProcessTree(
  target,
  {
    gracefulMs = 0,
    waitExitMs = 5000,
    pollIntervalMs = 40,
    knownDescendantPids = [],
    sampler = null,
  } = {},
) {
  const isChildObj = Boolean(target && typeof target === 'object' && typeof target.kill === 'function');
  const pid = normalizePid(target);
  const startedAt = performance.now();

  if (pid === null) {
    return { pid: null, killed: false, trackedPids: [], remainingPids: [], elapsedMs: 0 };
  }

  const trackedSet = new Set([pid, ...normalizePidList(knownDescendantPids)]);

  // Optionally capture descendants before terminating the root so we can verify every leaf exits.
  if (sampler && typeof sampler.sampleTree === 'function' && isProcessAlive(pid)) {
    try {
      const pre = await sampler.sampleTree([pid], { excludeSampler: true });
      for (const p of pre.pids) trackedSet.add(p);
    } catch {}
  }

  if (isChildObj && gracefulMs > 0 && target.exitCode === null && target.signalCode === null) {
    try { target.stdin?.end?.(); } catch {}
    const graceDeadline = performance.now() + gracefulMs;
    while (target.exitCode === null && target.signalCode === null && isProcessAlive(pid) && performance.now() < graceDeadline) {
      await delay(Math.min(pollIntervalMs, 50));
    }
  }

  let killed = false;
  if (isProcessAlive(pid) || [...trackedSet].some(p => isProcessAlive(p))) {
    if (process.platform === 'win32') {
      const killTargets = [...trackedSet].filter(p => isProcessAlive(p));
      if (!killTargets.includes(pid)) killTargets.unshift(pid);
      for (const kpid of killTargets) {
        await new Promise(resolve => {
          execFile(
            'taskkill.exe',
            ['/PID', String(kpid), '/T', '/F'],
            { windowsHide: true, timeout: 10000 },
            () => resolve(),
          );
        });
      }
      killed = true;
    } else {
      for (const kpid of trackedSet) {
        try { process.kill(-kpid, 'SIGKILL'); } catch {}
        try { process.kill(kpid, 'SIGKILL'); } catch {}
      }
      killed = true;
    }
  }

  const exitDeadline = performance.now() + Math.max(100, waitExitMs);
  let remainingPids = [...trackedSet].filter(p => isProcessAlive(p));
  while (remainingPids.length > 0 && performance.now() < exitDeadline) {
    await delay(pollIntervalMs);
    remainingPids = [...trackedSet].filter(p => isProcessAlive(p));
  }

  return {
    pid,
    killed,
    trackedPids: [...trackedSet],
    remainingPids,
    ok: remainingPids.length === 0,
    elapsedMs: Math.round(performance.now() - startedAt),
  };
}

/**
 * Creates a reusable, single persistent hidden PowerShell Win32 telemetry sampler.
 * Zero console window flash (`windowsHide: true` + `-WindowStyle Hidden`).
 */
export function createProcessTreeSampler({
  powershellPath = DEFAULT_POWERSHELL,
  env = process.env,
  timeoutMs = 15000,
} = {}) {
  if (process.platform !== 'win32') {
    throw new Error('Wave 6 Win32 process tree sampler requires Windows.');
  }

  const script = buildSamplerBootstrapScript({ oneshot: false });
  const encoded = toEncodedCommand(script);
  const child = spawn(
    powershellPath,
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    {
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  let stdoutBuf = '';
  let stderrBuf = '';
  let nextReqId = 1;
  let closed = false;
  const pending = new Map();

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    stderrBuf += chunk;
    if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192);
  });

  function failAll(reason) {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(id);
    }
  }

  child.stdout.on('data', chunk => {
    stdoutBuf += chunk;
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const id = Number(msg?.id);
      if (id && pending.has(id)) {
        const entry = pending.get(id);
        pending.delete(id);
        clearTimeout(entry.timer);
        if (msg.ok === false) entry.reject(new Error(msg.error || 'Telemetry sampler error'));
        else entry.resolve(msg);
      } else if (msg?.ok === false && pending.size === 1) {
        const [[onlyId, entry]] = pending.entries();
        pending.delete(onlyId);
        clearTimeout(entry.timer);
        entry.reject(new Error(msg.error || 'Telemetry sampler error'));
      }
    }
  });

  child.on('error', err => {
    closed = true;
    failAll(`Telemetry sampler spawn error: ${err?.message || String(err)}`);
  });
  child.on('exit', (code, signal) => {
    closed = true;
    failAll(`Telemetry sampler exited unexpectedly (code=${code}, signal=${signal}): ${stderrBuf.trim()}`);
  });

  function sendCommand(payload, reqTimeoutMs = timeoutMs) {
    if (closed || child.exitCode !== null || child.stdin.destroyed) {
      return Promise.reject(new Error(`Telemetry sampler is closed (stderr=${stderrBuf.trim()})`));
    }
    const id = nextReqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Telemetry sampler request "${payload.op}" timed out after ${reqTimeoutMs}ms`));
      }, reqTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  async function sampleTree(
    rootPids,
    {
      excludePids = [],
      excludeSampler = true,
      includeChildren = true,
      minStartUnixMs = 0,
      requestTimeoutMs = timeoutMs,
    } = {},
  ) {
    const roots = normalizePidList(rootPids);
    if (roots.length === 0) return emptyTreeSnapshot([]);
    const excl = normalizePidList(excludePids);
    const resp = await sendCommand(
      {
        op: 'sampleTree',
        pids: roots,
        excludePids: excl,
        excludeSampler: excludeSampler !== false,
        includeChildren: includeChildren !== false,
        minStartUnixMs,
      },
      requestTimeoutMs,
    );
    return aggregateTreeSnapshot(resp.data, roots);
  }

  async function sampleProcess(pid, opts = {}) {
    return sampleTree(pid, { ...opts, includeChildren: false });
  }

  async function ping(requestTimeoutMs = timeoutMs) {
    return sendCommand({ op: 'ping' }, requestTimeoutMs);
  }

  async function close() {
    if (closed && child.exitCode !== null) return;
    closed = true;
    try {
      if (!child.stdin.destroyed && child.exitCode === null) {
        await Promise.race([
          sendCommand({ op: 'quit' }, 1500).catch(() => {}),
          delay(1500),
        ]);
      }
    } catch {}
    try { child.stdin.end(); } catch {}
    const waitEnd = performance.now() + 2000;
    while (child.exitCode === null && performance.now() < waitEnd) {
      await delay(30);
    }
    if (child.exitCode === null && child.pid) {
      await killProcessTree(child.pid, { waitExitMs: 3000 });
    }
    failAll('Telemetry sampler closed');
  }

  return {
    get pid() { return child.pid ?? null; },
    get closed() { return closed; },
    ping,
    sampleTree,
    sampleProcess,
    close,
  };
}

/**
 * Samples a single process and its complete descendant tree.
 * Uses `options.sampler` when provided; otherwise runs a one-shot hidden PowerShell
 * Win32 snapshot process that exits immediately (zero persistent background process).
 */
export async function sampleProcessTree(
  rootPids,
  {
    excludePids = [],
    excludeSampler = true,
    includeChildren = true,
    minStartUnixMs = 0,
    sampler = null,
    powershellPath = DEFAULT_POWERSHELL,
    env = process.env,
    timeoutMs = 15000,
  } = {},
) {
  const roots = normalizePidList(rootPids);
  if (roots.length === 0) return emptyTreeSnapshot([]);

  if (sampler && typeof sampler.sampleTree === 'function') {
    return sampler.sampleTree(roots, {
      excludePids,
      excludeSampler,
      includeChildren,
      minStartUnixMs,
      requestTimeoutMs: timeoutMs,
    });
  }

  if (process.platform !== 'win32') {
    throw new Error('sampleProcessTree requires Windows.');
  }

  const excl = normalizePidList(excludePids);
  const script = buildSamplerBootstrapScript({
    oneshot: true,
    rootPids: roots,
    excludePids: excl,
    includeChildren,
    minStartUnixMs,
  });
  const encoded = toEncodedCommand(script);

  const stdout = await new Promise((resolve, reject) => {
    execFile(
      powershellPath,
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      {
        env,
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, out, errOut) => {
        if (err) {
          reject(new Error(`sampleProcessTree snapshot failed: ${err.message}${errOut ? ` | stderr: ${errOut.trim()}` : ''}`));
          return;
        }
        resolve(out);
      },
    );
  });

  const lines = String(stdout).trim().split(/\r?\n/).filter(Boolean);
  const lastJsonLine = lines.at(-1);
  if (!lastJsonLine) {
    throw new Error('sampleProcessTree returned empty output');
  }
  const raw = JSON.parse(lastJsonLine);
  return aggregateTreeSnapshot(raw, roots);
}

/**
 * Convenience helper to sample a single process (without descendants).
 */
export async function sampleProcess(pid, options = {}) {
  return sampleProcessTree(pid, { ...options, includeChildren: false });
}

// ============================================================================
// Statistical Aggregators: Latency Percentiles, Memory Slope & Resource Budgets
// ============================================================================

/**
 * Computes linear-interpolated percentile (p in [0, 100]) on an already sorted numeric array.
 */
export function percentile(sortedValues, p) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) return 0;
  const clamped = Math.min(100, Math.max(0, Number(p) || 0));
  if (sortedValues.length === 1) return round2(sortedValues[0]);
  const rank = (clamped / 100) * (sortedValues.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return round2(sortedValues[lo]);
  const weight = rank - lo;
  return round2(sortedValues[lo] + (sortedValues[hi] - sortedValues[lo]) * weight);
}

/**
 * Summarizes latency samples (in milliseconds) with min / avg / p50 / p95 / p99 / max.
 */
export function computeLatencyStats(samplesMs) {
  const clean = (Array.isArray(samplesMs) ? samplesMs : [])
    .map(Number)
    .filter(n => Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b);

  if (clean.length === 0) {
    return { count: 0, min: 0, avg: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  }

  let sum = 0;
  for (const v of clean) sum += v;

  return {
    count: clean.length,
    min: round2(clean[0]),
    avg: round2(sum / clean.length),
    p50: percentile(clean, 50),
    p95: percentile(clean, 95),
    p99: percentile(clean, 99),
    max: round2(clean[clean.length - 1]),
  };
}

/**
 * Bucketed latency collector for multi-phase Soak / Chaos / Benchmark runs.
 */
export function createLatencyCollector() {
  const all = [];
  const buckets = new Map();

  function record(durationMs, bucket = 'default') {
    const val = Number(durationMs);
    if (!Number.isFinite(val) || val < 0) return;
    all.push(val);
    const key = String(bucket || 'default');
    let arr = buckets.get(key);
    if (!arr) {
      arr = [];
      buckets.set(key, arr);
    }
    arr.push(val);
  }

  async function measure(bucket, fn) {
    if (typeof bucket === 'function') {
      fn = bucket;
      bucket = 'default';
    }
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      record(performance.now() - t0, bucket);
    }
  }

  function summary() {
    const byBucket = {};
    for (const [k, arr] of buckets.entries()) {
      byBucket[k] = computeLatencyStats(arr);
    }
    return {
      overall: computeLatencyStats(all),
      byBucket,
    };
  }

  return { record, measure, summary };
}

/**
 * Ordinary Least Squares (OLS) linear regression on [{ x, y }] pairs.
 */
export function computeLinearRegression(points) {
  const valid = (Array.isArray(points) ? points : [])
    .filter(pt => pt && Number.isFinite(pt.x) && Number.isFinite(pt.y));

  if (valid.length === 0) {
    return { count: 0, slope: 0, intercept: 0, r2: 0, startY: 0, endY: 0, deltaY: 0 };
  }
  const startY = valid[0].y;
  const endY = valid[valid.length - 1].y;
  if (valid.length === 1) {
    return { count: 1, slope: 0, intercept: startY, r2: 0, startY: round4(startY), endY: round4(endY), deltaY: 0 };
  }

  let sumX = 0;
  let sumY = 0;
  for (const pt of valid) {
    sumX += pt.x;
    sumY += pt.y;
  }
  const meanX = sumX / valid.length;
  const meanY = sumY / valid.length;

  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const pt of valid) {
    const dx = pt.x - meanX;
    const dy = pt.y - meanY;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }

  const slope = sxx > 0 ? sxy / sxx : 0;
  const intercept = meanY - slope * meanX;
  const r2 = sxx > 0 && syy > 0 ? Math.min(1, Math.max(0, (sxy * sxy) / (sxx * syy))) : 0;

  return {
    count: valid.length,
    slope,
    intercept,
    r2: round4(r2),
    startY: round4(startY),
    endY: round4(endY),
    deltaY: round4(endY - startY),
  };
}

/**
 * Computes exact median of a numeric array (filtering non-finite values).
 */
export function median(values) {
  const clean = (Array.isArray(values) ? values : [])
    .map(Number)
    .filter(n => Number.isFinite(n))
    .sort((a, b) => a - b);
  if (clean.length === 0) return 0;
  const mid = Math.floor(clean.length / 2);
  if (clean.length % 2 === 1) return clean[mid];
  return (clean[mid - 1] + clean[mid]) / 2;
}

/**
 * Theil-Sen robust non-parametric linear slope estimator: median of all pairwise
 * slopes (y_j - y_i) / (x_j - x_i) for i < j with |x_j - x_i| > 1e-9.
 * Naturally resistant to isolated GC spikes and sawtooth cycles without requiring
 * unsafe R^2 exemptions.
 */
export function computeTheilSenSlope(points) {
  const valid = (Array.isArray(points) ? points : [])
    .filter(pt => pt && Number.isFinite(pt.x) && Number.isFinite(pt.y));

  if (valid.length === 0) {
    return { count: 0, pairCount: 0, slope: 0, startY: 0, endY: 0, deltaY: 0 };
  }
  const startY = valid[0].y;
  const endY = valid[valid.length - 1].y;
  if (valid.length === 1) {
    return { count: 1, pairCount: 0, slope: 0, startY: round4(startY), endY: round4(endY), deltaY: 0 };
  }

  // Cap pairwise O(n^2) work on very long runs (> 500 samples) by uniform striding
  // while preserving first and last points.
  let sample = valid;
  if (valid.length > 500) {
    const maxPts = 400;
    sample = [];
    for (let k = 0; k < maxPts; k++) {
      const idx = Math.round((k * (valid.length - 1)) / (maxPts - 1));
      sample.push(valid[idx]);
    }
  }

  const slopes = [];
  for (let i = 0; i < sample.length - 1; i++) {
    const xi = sample[i].x;
    const yi = sample[i].y;
    for (let j = i + 1; j < sample.length; j++) {
      const dx = sample[j].x - xi;
      if (Math.abs(dx) <= 1e-9) continue;
      slopes.push((sample[j].y - yi) / dx);
    }
  }

  const slope = slopes.length > 0 ? median(slopes) : 0;
  return {
    count: valid.length,
    pairCount: slopes.length,
    slope,
    startY: round4(startY),
    endY: round4(endY),
    deltaY: round4(endY - startY),
  };
}

/**
 * Computes quartile tail-minus-early-steady median delta: median(Q4) - median(Q2),
 * discarding Q1 (first 25% warmup) so startup allocations do not distort steady-state
 * drift while sustained GC-sawtooth growth is reliably detected.
 */
export function computeTailMedianDelta(values) {
  const clean = (Array.isArray(values) ? values : [])
    .map(Number)
    .filter(n => Number.isFinite(n));
  const n = clean.length;
  if (n === 0) {
    return { q2Median: 0, q4Median: 0, tailMedianDelta: 0, q2Count: 0, q4Count: 0 };
  }
  if (n === 1) {
    const v = round4(clean[0]);
    return { q2Median: v, q4Median: v, tailMedianDelta: 0, q2Count: 1, q4Count: 1 };
  }

  let q2;
  let q4;
  if (n === 2) {
    q2 = [clean[0]];
    q4 = [clean[1]];
  } else if (n === 3) {
    q2 = [clean[1]];
    q4 = [clean[2]];
  } else {
    const q1End = Math.max(1, Math.floor(n * 0.25));
    const q2End = Math.max(q1End + 1, Math.floor(n * 0.5));
    const q3End = Math.min(n - 1, Math.max(q2End, Math.floor(n * 0.75)));
    q2 = clean.slice(q1End, q2End);
    q4 = clean.slice(q3End);
  }

  const q2Med = median(q2);
  const q4Med = median(q4);
  return {
    q2Median: round4(q2Med),
    q4Median: round4(q4Med),
    tailMedianDelta: round4(q4Med - q2Med),
    q2Count: q2.length,
    q4Count: q4.length,
  };
}

function sliceSteadyWindow(snapshots, warmupRatio = 0.15) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) return [];
  if (snapshots.length <= 3) return snapshots;
  const ratio = Math.min(0.5, Math.max(0, Number(warmupRatio) || 0));
  const drop = Math.min(snapshots.length - 2, Math.floor(snapshots.length * ratio));
  return snapshots.slice(drop);
}

/**
 * Computes memory growth slopes (OLS diagnostic + Theil-Sen robust slope + Q4-Q2 tail
 * median delta) in MB/100ops and MB/min after excluding the warmup period.
 */
export function computeMemorySlope(
  snapshots,
  {
    metric = 'privateMb',
    warmupRatio = 0.15,
    opsKey = 'ops',
  } = {},
) {
  const list = (Array.isArray(snapshots) ? snapshots : []).filter(s => s && Number.isFinite(Number(s[metric])));
  if (list.length === 0) {
    return {
      metric,
      sampleCount: 0,
      usedCount: 0,
      startMb: 0,
      endMb: 0,
      deltaMb: 0,
      steadyDeltaMb: 0,
      peakMb: 0,
      slopeMbPer100Ops: 0,
      slopeMbPerMin: 0,
      theilSenSlopeMbPer100Ops: 0,
      theilSenSlopeMbPerMin: 0,
      q2MedianMb: 0,
      q4MedianMb: 0,
      tailMedianDeltaMb: 0,
      r2Ops: 0,
      r2Time: 0,
    };
  }

  let peakMb = -Infinity;
  const allValues = [];
  for (const s of list) {
    const v = Number(s[metric]);
    allValues.push(v);
    if (v > peakMb) peakMb = v;
  }

  const steady = sliceSteadyWindow(list, warmupRatio);
  const t0 = Number.isFinite(Number(steady[0]?.timestampMs)) ? Number(steady[0].timestampMs) : 0;

  const opsPoints = steady.map((s, idx) => ({
    x: Number.isFinite(Number(s[opsKey])) ? Number(s[opsKey]) : idx,
    y: Number(s[metric]),
  }));
  const timePoints = steady.map((s, idx) => ({
    x: Number.isFinite(Number(s.timestampMs)) ? (Number(s.timestampMs) - t0) / 60000 : idx,
    y: Number(s[metric]),
  }));

  const opsReg = computeLinearRegression(opsPoints);
  const timeReg = computeLinearRegression(timePoints);
  const opsTheilSen = computeTheilSenSlope(opsPoints);
  const timeTheilSen = computeTheilSenSlope(timePoints);
  const tailStats = computeTailMedianDelta(allValues);

  const firstMb = Number(list[0][metric]);
  const lastMb = Number(list[list.length - 1][metric]);
  const steadyFirstMb = Number(steady[0][metric]);
  const steadyLastMb = Number(steady[steady.length - 1][metric]);

  return {
    metric,
    sampleCount: list.length,
    usedCount: steady.length,
    startMb: round2(firstMb),
    endMb: round2(lastMb),
    deltaMb: round2(lastMb - firstMb),
    steadyDeltaMb: round2(steadyLastMb - steadyFirstMb),
    peakMb: round2(peakMb),
    slopeMbPer100Ops: round4(opsReg.slope * 100),
    slopeMbPerMin: round4(timeReg.slope),
    theilSenSlopeMbPer100Ops: round4(opsTheilSen.slope * 100),
    theilSenSlopeMbPerMin: round4(timeTheilSen.slope),
    q2MedianMb: round2(tailStats.q2Median),
    q4MedianMb: round2(tailStats.q4Median),
    tailMedianDeltaMb: round2(tailStats.tailMedianDelta),
    r2Ops: opsReg.r2,
    r2Time: timeReg.r2,
  };
}

/**
 * Summarizes a time series of process-tree snapshots into Wave 6/7 memory/handle/GDI/USER metrics.
 */
export function summarizeProcessSeries(
  snapshots,
  {
    warmupRatio = 0.15,
    opsKey = 'ops',
  } = {},
) {
  const list = Array.isArray(snapshots) ? snapshots.filter(Boolean) : [];
  if (list.length === 0) {
    return {
      sampleCount: 0,
      usedCount: 0,
      durationMs: 0,
      rss: computeMemorySlope([], { metric: 'rssMb', warmupRatio, opsKey }),
      private: computeMemorySlope([], { metric: 'privateMb', warmupRatio, opsKey }),
      peakRssMb: 0,
      maxSumProcessPeaksMb: 0,
      peakPrivateMb: 0,
      handleStart: 0,
      handleEnd: 0,
      handleDelta: 0,
      steadyHandleDelta: 0,
      handleTailMedianDelta: 0,
      handleSlopePer100Ops: 0,
      theilSenHandleSlopePer100Ops: 0,
      peakHandleCount: 0,
      gdiStart: 0,
      gdiEnd: 0,
      gdiDelta: 0,
      steadyGdiDelta: 0,
      gdiTailMedianDelta: 0,
      peakGdiObjects: 0,
      userStart: 0,
      userEnd: 0,
      userDelta: 0,
      steadyUserDelta: 0,
      userTailMedianDelta: 0,
      peakUserObjects: 0,
      maxChildCount: 0,
      finalChildCount: 0,
    };
  }

  const steady = sliceSteadyWindow(list, warmupRatio);
  const first = list[0];
  const last = list[list.length - 1];
  const steadyFirst = steady[0];
  const steadyLast = steady[steady.length - 1];

  const rss = computeMemorySlope(list, { metric: 'rssMb', warmupRatio, opsKey });
  const priv = computeMemorySlope(list, { metric: 'privateMb', warmupRatio, opsKey });

  const handlePoints = steady.map((s, idx) => ({
    x: Number.isFinite(Number(s[opsKey])) ? Number(s[opsKey]) : idx,
    y: Number(s.handleCount) || 0,
  }));
  const handleReg = computeLinearRegression(handlePoints);
  const handleTheilSen = computeTheilSenSlope(handlePoints);
  const handleTail = computeTailMedianDelta(list.map(s => Number(s.handleCount) || 0));
  const gdiTail = computeTailMedianDelta(list.map(s => Number(s.gdiObjects) || 0));
  const userTail = computeTailMedianDelta(list.map(s => Number(s.userObjects) || 0));

  let peakRssMb = 0;
  let maxSumProcessPeaksMb = 0;
  let peakPrivateMb = 0;
  let peakHandleCount = 0;
  let peakGdiObjects = 0;
  let peakUserObjects = 0;
  let maxChildCount = 0;

  for (const s of list) {
    // The process high-water marks may have occurred at different times.
    peakRssMb = Math.max(peakRssMb, Number(s.rssMb) || 0);
    maxSumProcessPeaksMb = Math.max(maxSumProcessPeaksMb, Number(s.peakRssMb) || 0);
    peakPrivateMb = Math.max(peakPrivateMb, Number(s.privateMb) || 0);
    peakHandleCount = Math.max(peakHandleCount, Number(s.handleCount) || 0);
    peakGdiObjects = Math.max(peakGdiObjects, Number(s.gdiObjects) || 0);
    peakUserObjects = Math.max(peakUserObjects, Number(s.userObjects) || 0);
    maxChildCount = Math.max(maxChildCount, Number(s.childCount) || 0);
  }

  const tStart = Number(first.timestampMs) || 0;
  const tEnd = Number(last.timestampMs) || tStart;

  return {
    sampleCount: list.length,
    usedCount: steady.length,
    durationMs: Math.max(0, Math.round(tEnd - tStart)),
    rss,
    private: priv,
    peakRssMb: round2(peakRssMb),
    maxSumProcessPeaksMb: round2(maxSumProcessPeaksMb),
    peakPrivateMb: round2(peakPrivateMb),
    handleStart: Number(first.handleCount) || 0,
    handleEnd: Number(last.handleCount) || 0,
    handleDelta: (Number(last.handleCount) || 0) - (Number(first.handleCount) || 0),
    steadyHandleDelta: (Number(steadyLast.handleCount) || 0) - (Number(steadyFirst.handleCount) || 0),
    handleTailMedianDelta: round2(handleTail.tailMedianDelta),
    handleSlopePer100Ops: round4(handleReg.slope * 100),
    theilSenHandleSlopePer100Ops: round4(handleTheilSen.slope * 100),
    peakHandleCount,
    gdiStart: Number(first.gdiObjects) || 0,
    gdiEnd: Number(last.gdiObjects) || 0,
    gdiDelta: (Number(last.gdiObjects) || 0) - (Number(first.gdiObjects) || 0),
    steadyGdiDelta: (Number(steadyLast.gdiObjects) || 0) - (Number(steadyFirst.gdiObjects) || 0),
    gdiTailMedianDelta: round2(gdiTail.tailMedianDelta),
    peakGdiObjects,
    userStart: Number(first.userObjects) || 0,
    userEnd: Number(last.userObjects) || 0,
    userDelta: (Number(last.userObjects) || 0) - (Number(first.userObjects) || 0),
    steadyUserDelta: (Number(steadyLast.userObjects) || 0) - (Number(steadyFirst.userObjects) || 0),
    userTailMedianDelta: round2(userTail.tailMedianDelta),
    peakUserObjects,
    maxChildCount,
    finalChildCount: Number(last.childCount) || 0,
  };
}

/**
 * Single source of truth for evaluating 4D resource budgets (Peak RSS / Peak Private,
 * Theil-Sen slope + Q4-Q2 tail median delta, Handle delta/slope, GDI & USER delta)
 * with ZERO silent exemptions. Any single failing metric yields `passed: false`.
 */
export function evaluateResourceBudgets(summary, budgets = {}, label = 'process') {
  assert.ok(summary && typeof summary === 'object', `Missing summary for "${label}"`);
  const violations = [];
  const failedGates = [];
  const gates = {};

  const recordMax = (metricName, actual, limit, unit = '', extra = null) => {
    if (limit === undefined || limit === null) return;
    const numericLimit = Number(limit);
    const ok = Number.isFinite(actual) && Number.isFinite(numericLimit) && actual <= numericLimit;
    gates[metricName] = {
      actual: Number.isFinite(actual) ? actual : null,
      limit: numericLimit,
      unit: unit.trim(),
      passed: ok,
      ...(extra && typeof extra === 'object' ? extra : {}),
    };
    if (!ok) {
      failedGates.push(metricName);
      violations.push(`${metricName}=${actual}${unit} exceeded limit ${numericLimit}${unit}`);
    }
  };

  const pickRobustSlope = (series, robustKey, olsKey) => {
    if (Number.isFinite(series?.[robustKey])) return series[robustKey];
    return series?.[olsKey];
  };

  // Dimension 1: Robust memory trend (Theil-Sen slope & Q4-Q2 tail median delta, no R^2 exemption)
  recordMax(
    'private.theilSenSlopeMbPer100Ops',
    summary.private?.theilSenSlopeMbPer100Ops,
    budgets.maxTheilSenPrivateMbPer100Ops,
    ' MB/100ops',
    { olsActual: summary.private?.slopeMbPer100Ops ?? null, r2Ops: summary.private?.r2Ops ?? null },
  );
  recordMax(
    'private.theilSenSlopeMbPerMin',
    summary.private?.theilSenSlopeMbPerMin,
    budgets.maxTheilSenPrivateMbPerMin,
    ' MB/min',
    { olsActual: summary.private?.slopeMbPerMin ?? null },
  );
  recordMax(
    'private.tailMedianDeltaMb',
    summary.private?.tailMedianDeltaMb,
    budgets.maxTailMedianDeltaMb ?? budgets.maxPrivateTailMedianDeltaMb,
    ' MB',
    { q2MedianMb: summary.private?.q2MedianMb ?? null, q4MedianMb: summary.private?.q4MedianMb ?? null },
  );
  recordMax(
    'rss.theilSenSlopeMbPer100Ops',
    summary.rss?.theilSenSlopeMbPer100Ops,
    budgets.maxTheilSenRssMbPer100Ops,
    ' MB/100ops',
    { olsActual: summary.rss?.slopeMbPer100Ops ?? null },
  );
  recordMax(
    'rss.theilSenSlopeMbPerMin',
    summary.rss?.theilSenSlopeMbPerMin,
    budgets.maxTheilSenRssMbPerMin,
    ' MB/min',
    { olsActual: summary.rss?.slopeMbPerMin ?? null },
  );
  recordMax(
    'rss.tailMedianDeltaMb',
    summary.rss?.tailMedianDeltaMb,
    budgets.maxRssTailMedianDeltaMb,
    ' MB',
    { q2MedianMb: summary.rss?.q2MedianMb ?? null, q4MedianMb: summary.rss?.q4MedianMb ?? null },
  );

  // Backward-compatible slope budget aliases (use Theil-Sen when available; strictly NO exemption).
  recordMax(
    'private.slopeMbPer100Ops',
    pickRobustSlope(summary.private, 'theilSenSlopeMbPer100Ops', 'slopeMbPer100Ops'),
    budgets.maxPrivateSlopeMbPer100Ops,
    ' MB/100ops',
    { olsActual: summary.private?.slopeMbPer100Ops ?? null, theilSenActual: summary.private?.theilSenSlopeMbPer100Ops ?? null },
  );
  recordMax('private.olsSlopeMbPer100Ops', summary.private?.slopeMbPer100Ops, budgets.maxOlsPrivateSlopeMbPer100Ops, ' MB/100ops');
  recordMax(
    'private.slopeMbPerMin',
    pickRobustSlope(summary.private, 'theilSenSlopeMbPerMin', 'slopeMbPerMin'),
    budgets.maxPrivateSlopeMbPerMin,
    ' MB/min',
  );
  recordMax(
    'rss.slopeMbPer100Ops',
    pickRobustSlope(summary.rss, 'theilSenSlopeMbPer100Ops', 'slopeMbPer100Ops'),
    budgets.maxRssSlopeMbPer100Ops,
    ' MB/100ops',
    { olsActual: summary.rss?.slopeMbPer100Ops ?? null, theilSenActual: summary.rss?.theilSenSlopeMbPer100Ops ?? null },
  );
  recordMax('rss.olsSlopeMbPer100Ops', summary.rss?.slopeMbPer100Ops, budgets.maxOlsRssSlopeMbPer100Ops, ' MB/100ops');
  recordMax(
    'rss.slopeMbPerMin',
    pickRobustSlope(summary.rss, 'theilSenSlopeMbPerMin', 'slopeMbPerMin'),
    budgets.maxRssSlopeMbPerMin,
    ' MB/min',
  );

  // Dimension 2: Absolute peak memory caps (Peak RSS & Peak Private)
  recordMax('peakPrivateMb', summary.peakPrivateMb, budgets.maxPeakPrivateMb, ' MB');
  recordMax('peakRssMb', summary.peakRssMb, budgets.maxPeakRssMb, ' MB');

  // Dimension 3: Handle caps & robust handle slope
  recordMax('handleDelta', summary.handleDelta, budgets.maxHandleDelta, ' handles');
  recordMax('steadyHandleDelta', summary.steadyHandleDelta, budgets.maxSteadyHandleDelta, ' handles');
  recordMax('handleTailMedianDelta', summary.handleTailMedianDelta, budgets.maxHandleTailMedianDelta, ' handles');
  recordMax('peakHandleCount', summary.peakHandleCount, budgets.maxPeakHandleCount, ' handles');
  recordMax(
    'theilSenHandleSlopePer100Ops',
    summary.theilSenHandleSlopePer100Ops,
    budgets.maxTheilSenHandlePer100Ops,
    ' handles/100ops',
    { olsActual: summary.handleSlopePer100Ops ?? null },
  );
  recordMax(
    'handleSlopePer100Ops',
    Number.isFinite(summary.theilSenHandleSlopePer100Ops)
      ? summary.theilSenHandleSlopePer100Ops
      : summary.handleSlopePer100Ops,
    budgets.maxHandleSlopePer100Ops,
    ' handles/100ops',
    { olsActual: summary.handleSlopePer100Ops ?? null, theilSenActual: summary.theilSenHandleSlopePer100Ops ?? null },
  );

  // Dimension 4: GDI & USER object caps + process-tree child bounds
  recordMax('gdiDelta', summary.gdiDelta, budgets.maxGdiDelta, ' GDI');
  recordMax('steadyGdiDelta', summary.steadyGdiDelta, budgets.maxSteadyGdiDelta, ' GDI');
  recordMax('gdiTailMedianDelta', summary.gdiTailMedianDelta, budgets.maxGdiTailMedianDelta, ' GDI');
  recordMax('peakGdiObjects', summary.peakGdiObjects, budgets.maxPeakGdiObjects, ' GDI');
  recordMax('userDelta', summary.userDelta, budgets.maxUserDelta, ' USER');
  recordMax('steadyUserDelta', summary.steadyUserDelta, budgets.maxSteadyUserDelta, ' USER');
  recordMax('userTailMedianDelta', summary.userTailMedianDelta, budgets.maxUserTailMedianDelta, ' USER');
  recordMax('peakUserObjects', summary.peakUserObjects, budgets.maxPeakUserObjects, ' USER');
  recordMax('maxChildCount', summary.maxChildCount, budgets.maxChildCount, ' children');
  recordMax('finalChildCount', summary.finalChildCount, budgets.maxFinalChildCount, ' children');

  const allGatesPassed = Object.values(gates).every(g => g.passed === true);
  const passed = violations.length === 0 && allGatesPassed;

  return {
    label,
    passed,
    violations,
    failedGates,
    gates,
    summary,
  };
}

/**
 * Recursively audits any gate map or array of gate evaluations.
 * Guarantees that if ANY single gate has `passed === false`, the aggregate `passed` is `false`.
 */
export function aggregateGateResults(input) {
  const seen = new WeakSet();
  const failedGates = [];
  let totalGates = 0;
  let passedCount = 0;

  function visit(node, prefix) {
    if (!node || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        visit(node[i], prefix ? `${prefix}[${i}]` : `[${i}]`);
      }
      return;
    }

    const keys = Object.keys(node);
    const beforeTotal = totalGates;
    const beforeFailed = failedGates.length;

    for (const k of keys) {
      if (k === 'summary' || k === 'observedSteady') continue;
      const v = node[k];
      if (v && typeof v === 'object') {
        visit(v, prefix ? `${prefix}.${k}` : k);
      }
    }

    if (typeof node.passed === 'boolean') {
      if (totalGates === beforeTotal) {
        totalGates += 1;
        if (node.passed) passedCount += 1;
        else failedGates.push(prefix || 'gate');
      } else if (node.passed === false && failedGates.length === beforeFailed) {
        totalGates += 1;
        failedGates.push(prefix || 'gate');
      }
    }
  }

  visit(input, '');
  return {
    passed: failedGates.length === 0,
    totalGates,
    passedCount,
    failedCount: failedGates.length,
    failedGates,
  };
}

/**
 * Asserts Wave 6/7 memory slope (Theil-Sen), tail median delta, peak memory, handle delta,
 * GDI/USER object delta, and child-process count budgets against a `summarizeProcessSeries()`
 * result with zero silent exemptions.
 */
export function assertResourceBudgets(summary, budgets = {}, label = 'process') {
  const evaluation = evaluateResourceBudgets(summary, budgets, label);
  if (!evaluation.passed) {
    assert.fail(
      `Resource budget violation for "${label}": ${evaluation.violations.join('; ')} | failedGates=${JSON.stringify(evaluation.failedGates)} | summary=${JSON.stringify(summary)}`,
    );
  }
  return evaluation;
}

// ============================================================================
// Orphan Process Detection & Lifecycle Process Guard
// ============================================================================

/**
 * Detects any surviving tracked root processes OR orphaned descendants whose parent PID
 * was among `trackedPids`.
 */
export async function findOrphanProcesses(
  trackedPids,
  {
    excludePids = [],
    minStartUnixMs = 0,
    sampler = null,
    powershellPath = DEFAULT_POWERSHELL,
    env = process.env,
    timeoutMs = 15000,
  } = {},
) {
  const roots = normalizePidList(trackedPids);
  if (roots.length === 0) return [];
  const snap = await sampleProcessTree(roots, {
    excludePids,
    excludeSampler: true,
    includeChildren: true,
    minStartUnixMs,
    sampler,
    powershellPath,
    env,
    timeoutMs,
  });
  return snap.processes;
}

/**
 * Verifies that every tracked process and its entire descendant tree has exited (0 orphans).
 */
export async function assertNoOrphanProcesses(
  trackedPids,
  {
    waitTimeoutMs = 2000,
    intervalMs = 60,
    excludePids = [],
    minStartUnixMs = 0,
    sampler = null,
    label = 'orphan-check',
  } = {},
) {
  const roots = normalizePidList(trackedPids);
  if (roots.length === 0) return { ok: true, orphans: [] };

  let lastOrphans = [];
  const deadline = performance.now() + Math.max(0, waitTimeoutMs);
  while (true) {
    lastOrphans = await findOrphanProcesses(roots, { excludePids, minStartUnixMs, sampler });
    if (lastOrphans.length === 0) {
      return { ok: true, orphans: [] };
    }
    if (performance.now() >= deadline) break;
    await delay(Math.min(intervalMs, Math.max(10, Math.ceil(deadline - performance.now()))));
  }

  console.log('FIRST_FAIL_RECORDED',label,Date.now(),lastOrphans.map(p=>[p.pid,p.parentPid,p.name]));
  const since = performance.now();
  for(const ms of [500,2000,5000,10000,20000,30000,45000,60000]){
    await delay(Math.max(0,since+ms-performance.now()));
    const live=await findOrphanProcesses(roots,{excludePids,minStartUnixMs,sampler});
    console.log('TAIL_EXIT',ms,live.map(p=>[p.pid,p.parentPid,p.name]));
    if (!live.length)break;
  }
  const summary = lastOrphans.map(p => `${p.name}(pid=${p.pid},ppid=${p.parentPid})`).join(', ');
  assert.fail(
    `Orphan process leak detected in "${label}": ${lastOrphans.length} process(es) still alive after exit: [${summary}]`,
  );
}

/**
 * Tracks all child processes spawned during a test and guarantees 0-orphan teardown.
 */
export function createProcessGuard({ sampler = null } = {}) {
  const tracked = [];
  const seenPids = new Set();
  const createdAtMs = Date.now();

  function track(childOrPid, label = 'child') {
    const pid = normalizePid(childOrPid);
    if (pid === null || seenPids.has(pid)) return pid;
    seenPids.add(pid);
    console.log('TRACK_OWNED',label,pid,Date.now());
    tracked.push({
      pid,
      child: childOrPid && typeof childOrPid === 'object' ? childOrPid : null,
      label: String(label || 'child'),
      trackedAtMs: Date.now(),
      knownDescendants: new Set(),
    });
    return pid;
  }

  async function recordDescendants(opts = {}) {
    const activeSampler = opts.sampler || sampler;
    for (const entry of tracked) {
      if (!isProcessAlive(entry.pid)) continue;
      try {
        const snap = await sampleProcessTree([entry.pid], {
          sampler: activeSampler,
          minStartUnixMs: entry.trackedAtMs,
        });
        for (const dpid of snap.descendantPids) entry.knownDescendants.add(dpid);
      } catch {}
    }
  }

  async function cleanupAndAssertZeroOrphans({
    gracefulMs = 1500,
    waitExitMs = 5000,
    orphanWaitMs = 2000,
    label = 'process-guard',
    sampler: overrideSampler = null,
  } = {}) {
    const activeSampler = overrideSampler || sampler;
    const allPids = new Set();
    for (const entry of tracked) {
      allPids.add(entry.pid);
      for (const d of entry.knownDescendants) allPids.add(d);
    }

    for (const entry of [...tracked].reverse()) {
      const target = entry.child || entry.pid;
      const res = await killProcessTree(target, {
        gracefulMs,
        waitExitMs,
        knownDescendantPids: [...entry.knownDescendants],
        sampler: activeSampler,
      });
      for (const tp of res.trackedPids) allPids.add(tp);
    }

    return assertNoOrphanProcesses([...allPids], {
      waitTimeoutMs: orphanWaitMs,
      minStartUnixMs: createdAtMs,
      sampler: activeSampler,
      label,
    });
  }

  return {
    track,
    recordDescendants,
    get trackedPids() { return [...seenPids]; },
    cleanupAndAssertZeroOrphans,
  };
}

// ============================================================================
// High-Level Wave 6 Telemetry Session (Report + NDJSON Timeseries)
// ============================================================================

export function createTelemetrySession({
  runId = `w6-${Date.now()}`,
  suiteId = 'suite',
  mode = 'quick',
  gitSha = null,
  timeseriesPath = null,
  powershellPath = DEFAULT_POWERSHELL,
  env = process.env,
} = {}) {
  const resolvedGitSha = gitSha ?? resolveGitSha();
  const sampler = createProcessTreeSampler({ powershellPath, env });
  const latencies = createLatencyCollector();
  const seriesByGroup = new Map();
  const budgetChecks = new Map();
  const recoveries = [];
  const zeroInterference = {
    flashViolations: 0,
    foregroundStolen: 0,
    orphanPids: 0,
    humanInterventions: 0,
  };
  const startedAtMs = Date.now();

  async function sampleGroup(groupName, rootPids, { ops = undefined, excludePids = [] } = {}) {
    const snap = await sampler.sampleTree(rootPids, { excludePids, excludeSampler: true });
    const enriched = ops !== undefined ? { ...snap, ops } : snap;
    let arr = seriesByGroup.get(groupName);
    if (!arr) {
      arr = [];
      seriesByGroup.set(groupName, arr);
    }
    arr.push(enriched);
    if (timeseriesPath) {
      await appendFile(
        timeseriesPath,
        `${JSON.stringify({ runId, suiteId, group: groupName, ...enriched })}\n`,
        'utf8',
      );
    }
    return enriched;
  }

  function recordBudgetCheck(evaluation) {
    if (!evaluation || typeof evaluation !== 'object') return evaluation;
    const key = String(evaluation.label || `budget_${budgetChecks.size + 1}`);
    budgetChecks.set(key, {
      label: key,
      passed: Boolean(evaluation.passed),
      failedGates: Array.isArray(evaluation.failedGates) ? [...evaluation.failedGates] : [],
      violations: Array.isArray(evaluation.violations) ? [...evaluation.violations] : [],
      gates: evaluation.gates && typeof evaluation.gates === 'object' ? { ...evaluation.gates } : {},
    });
    return evaluation;
  }

  function recordRecovery({ id = 'fault', injectedAtMs, recoveredAtMs, succeeded }) {
    const mttrMs =
      succeeded && Number.isFinite(injectedAtMs) && Number.isFinite(recoveredAtMs)
        ? Math.max(0, Math.round(recoveredAtMs - injectedAtMs))
        : null;
    recoveries.push({ id, succeeded: Boolean(succeeded), mttrMs });
  }

  function buildReport({ iterations = 0, passed = true, warmupRatio = 0.15, gates = null } = {}) {
    const processes = {};
    for (const [group, arr] of seriesByGroup.entries()) {
      const s = summarizeProcessSeries(arr, { warmupRatio });
      processes[group] = {
        sampleCount: s.sampleCount,
        peakRssMb: s.peakRssMb,
        maxSumProcessPeaksMb: s.maxSumProcessPeaksMb,
        peakPrivateMb: s.peakPrivateMb,
        slopeMbPer100: s.private.slopeMbPer100Ops,
        slopeMbPerMin: s.private.slopeMbPerMin,
        theilSenSlopeMbPer100: s.private.theilSenSlopeMbPer100Ops,
        theilSenSlopeMbPerMin: s.private.theilSenSlopeMbPerMin,
        q2MedianPrivateMb: s.private.q2MedianMb,
        q4MedianPrivateMb: s.private.q4MedianMb,
        tailMedianDeltaMb: s.private.tailMedianDeltaMb,
        rssSlopeMbPer100: s.rss.slopeMbPer100Ops,
        rssTheilSenSlopeMbPer100: s.rss.theilSenSlopeMbPer100Ops,
        rssTailMedianDeltaMb: s.rss.tailMedianDeltaMb,
        handleDelta: s.handleDelta,
        steadyHandleDelta: s.steadyHandleDelta,
        handleTailMedianDelta: s.handleTailMedianDelta,
        handleSlopePer100: s.handleSlopePer100Ops,
        theilSenHandleSlopePer100: s.theilSenHandleSlopePer100Ops,
        peakHandleCount: s.peakHandleCount,
        gdiDelta: s.gdiDelta,
        steadyGdiDelta: s.steadyGdiDelta,
        gdiTailMedianDelta: s.gdiTailMedianDelta,
        peakGdiObjects: s.peakGdiObjects,
        userDelta: s.userDelta,
        steadyUserDelta: s.steadyUserDelta,
        userTailMedianDelta: s.userTailMedianDelta,
        peakUserObjects: s.peakUserObjects,
        maxChildCount: s.maxChildCount,
        finalChildCount: s.finalChildCount,
      };
    }

    const mttrSamples = recoveries.filter(r => r.succeeded && r.mttrMs !== null).map(r => r.mttrMs);
    const recovery = {
      injected: recoveries.length,
      succeeded: recoveries.filter(r => r.succeeded).length,
      mttrMs: mttrSamples.length ? computeLatencyStats(mttrSamples) : null,
    };

    const latencySummary = latencies.summary();
    const recordedBudgets = {};
    for (const [k, v] of budgetChecks.entries()) {
      recordedBudgets[k] = v;
    }

    const budgetAgg = aggregateGateResults(recordedBudgets);
    const externalGatesAgg = gates ? aggregateGateResults(gates) : { passed: true, failedGates: [] };
    const effectivePassed = Boolean(passed) && budgetAgg.passed && externalGatesAgg.passed;

    return {
      runId,
      gitSha: resolvedGitSha,
      mode,
      suiteId,
      startedAtMs,
      durationMs: Math.max(0, Date.now() - startedAtMs),
      iterations,
      passed: effectivePassed,
      latencyMs: latencySummary.overall,
      latencyByBucket: latencySummary.byBucket,
      processes,
      ...(budgetChecks.size > 0 ? { resourceBudgetEvaluations: recordedBudgets } : {}),
      recovery,
      zeroInterference: { ...zeroInterference },
    };
  }

  async function close() {
    await sampler.close();
  }

  return {
    sampler,
    latencies,
    zeroInterference,
    sampleGroup,
    recordBudgetCheck,
    recordRecovery,
    getSeries: groupName => seriesByGroup.get(groupName) || [],
    summarizeGroup: (groupName, opts) => summarizeProcessSeries(seriesByGroup.get(groupName) || [], opts),
    buildReport,
    close,
  };
}
