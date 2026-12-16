// W5S2-12 Adversarial QA Suite 3: Multi-Monitor Negative Coords, Private NTFS ACL & Zero Console Flash.
// Covers:
//   1. Multi-monitor negative coordinates (left/top/top-left secondary displays x<0 / y<0) & mixed-DPI edges:
//      - buildVisualRegionClip / mapVisualPointToScreen / mapVisualBoxToScreen exact zero-drift round-trip
//        at 0.5x / 1x / 2x scales plus VisualControls end-to-end observe->resolve on negative-origin monitors.
//      - windows-takeover.cs ClampRectToWorkArea & ResolveHostRestoreBounds (freshly compiled temp DLL) and
//        windows-uia.ps1 ClampWindowPosition / Convert-Rect / MakeLParam / Get-DisplayCoordinateSummary plus
//        live persistent windows-uia.ps1 move_window on an inactive odd-sized WinForms fixture, verifying
//        disconnected orphan coordinates snap back into active work areas with strictly integer centerX/centerY.
//      - Offline turn report negative-origin highlight box normalization into [0%, 100%].
//   2. Private temp directory NTFS ACL enforcement:
//      - makePrivateTemp(dir) verified via real PowerShell Get-Acl (AreAccessRulesProtected === true,
//        zero inherited ACEs, zero unexpected principals / write-capable accounts outside current user,
//        SYSTEM, and Administrators; plus positive inheritance propagation and negative tainted-ACL stripping).
//   3. Zero foreground console flash dual-track gate:
//      - Static source audit across all mcp/*.mjs and scripts/*.ps1 background spawn/execFile/ProcessStartInfo/
//        CreateProcess/Start-Process call sites (explicitly excluding openBrowserStore and documented user GUI
//        launchers) plus negative self-test of the static auditor.
//      - Live dynamic Win32 ConsoleWindowClass/PseudoConsoleWindow/CASCADIA monitor (/target:winexe with
//        SetWinEventHook + 15ms EnumWindows fallback) running while triggering browser-extension-install.mjs
//        probeNativeHost (valid stub, bad PE, missing exe) and `mcp/server.mjs --self-test`, asserting
//        flashViolations === 0.
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import {
  buildNativeHostProbeCommand,
  compileWithCsc,
  cscPath,
  probeNativeHost,
} from '../mcp/browser-extension-install.mjs';
import { generateOfflineTurnReportHtml } from '../mcp/turn-report.mjs';
import {
  VisualControls,
  buildVisualRegionClip,
  mapVisualBoxToScreen,
  mapVisualPointToScreen,
} from '../mcp/visual-controls.mjs';
import { makePrivateTemp } from './private-temp.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const mcpDir = path.join(repoRoot, 'mcp');
const scriptsDir = path.join(repoRoot, 'scripts');
const takeoverCsPath = path.join(scriptsDir, 'windows-takeover.cs');
const uiaScriptPath = path.join(scriptsDir, 'windows-uia.ps1');
const serverScriptPath = path.join(mcpDir, 'server.mjs');
const powershell =
  process.env.WINDOWS_CU_POWERSHELL ||
  path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

assert.equal(process.platform, 'win32', 'W5S2-12 adversarial QA suite requires Windows');

// Strip PowerShell 7 / Core module paths so Windows PowerShell 5.1 (powershell.exe)
// never loads .NET 6+/Core versions of built-in modules such as
// Microsoft.PowerShell.Security (Get-Acl / Set-Acl) when launched from pwsh 7 (R3-09).
function isPowerShell7ModulePath(entry) {
  const normalized = String(entry || '').trim().replace(/\//g, '\\').replace(/\\+$/, '');
  if (!normalized) return true;
  if (/\\powershell\\7(?:[-.][^\\]*)?(?:\\|$)/i.test(normalized)) return true;
  if (/\\(?:documents|program files(?: \(x86\))?|programdata)\\powershell\\modules(?:\\|$)/i.test(normalized)) {
    return true;
  }
  if (/(?:^|\\)powershell\\modules(?:\\|$)/i.test(normalized)) return true;
  return false;
}

function buildPs51Env(baseEnv = process.env, overrides = {}) {
  const merged = {};
  let rawModulePath = '';
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined) continue;
    if (/^psmodulepath$/i.test(key)) {
      rawModulePath = rawModulePath ? `${rawModulePath};${value}` : String(value);
      continue;
    }
    merged[key] = value;
  }
  for (const [key, value] of Object.entries(overrides || {})) {
    if (/^psmodulepath$/i.test(key)) {
      rawModulePath = value == null ? '' : String(value);
      continue;
    }
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }

  const systemRoot = merged.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
  const winPs51Modules = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  const seen = new Set();
  const cleaned = [];
  for (const part of rawModulePath.split(';')) {
    const trimmed = part.trim();
    if (!trimmed || isPowerShell7ModulePath(trimmed)) continue;
    const normKey = trimmed.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    if (seen.has(normKey)) continue;
    seen.add(normKey);
    cleaned.push(trimmed);
  }
  const winPsKey = winPs51Modules.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  if (!seen.has(winPsKey)) {
    cleaned.push(winPs51Modules);
  }
  merged.PSModulePath = cleaned.join(';');
  return merged;
}

function isWindowsPowerShellExe(file) {
  return path.basename(String(file || '')).toLowerCase() === 'powershell.exe';
}

function execFileAsync(file, args, options = {}) {
  const effectiveOptions = { windowsHide: true, encoding: 'utf8', ...options };
  if (isWindowsPowerShellExe(file)) {
    effectiveOptions.env = buildPs51Env(options.env || process.env);
  }
  return new Promise((resolve, reject) => {
    execFile(file, args, effectiveOptions, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

function renderSolidPng(width, height, rgb = [48, 96, 160]) {
  const pngSig = Buffer.from('89504e470d0a1a0a', 'hex');
  const chunk = (type, data) => {
    const buf = Buffer.alloc(12 + data.length);
    buf.writeUInt32BE(data.length, 0);
    buf.write(type, 4, 'ascii');
    data.copy(buf, 8);
    buf.writeUInt32BE(crc32(buf.subarray(4, -4)), buf.length - 4);
    return buf;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6; // RGBA
  const stride = width * 4 + 1;
  const row = Buffer.alloc(stride);
  row[0] = 0;
  for (let x = 0; x < width; x++) {
    const off = 1 + x * 4;
    row[off] = rgb[0];
    row[off + 1] = rgb[1];
    row[off + 2] = rgb[2];
    row[off + 3] = 255;
  }
  const rows = Buffer.allocUnsafe(height * stride);
  for (let y = 0; y < height; y++) row.copy(rows, y * stride);
  return Buffer.concat([
    pngSig,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function locateCsc() {
  const found = cscPath();
  if (found) return found;
  const probe = spawnSync(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-Command',
      '[IO.Path]::Combine([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory(), "csc.exe")',
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 15000, env: buildPs51Env() }
  );
  assert.equal(probe.status, 0, `Failed to locate csc.exe: ${probe.stderr}`);
  const resolved = probe.stdout.trim();
  assert.ok(existsSync(resolved), `csc.exe not found at ${resolved}`);
  return resolved;
}

function compileCSharp(cscExe, sourcePath, outPath, { target = 'library', references = [], warnAsError = true } = {}) {
  const args = [
    '/nologo',
    ...(warnAsError ? ['/warnaserror'] : []),
    '/codepage:65001',
    `/target:${target}`,
    `/out:${outPath}`,
    ...references.map((r) => `/r:${r}`),
    sourcePath,
  ];
  const res = spawnSync(cscExe, args, { encoding: 'utf8', windowsHide: true, timeout: 45000 });
  const combined = `${res.stdout || ''}${res.stderr || ''}`.trim();
  assert.equal(
    res.status,
    0,
    `csc.exe failed for ${path.basename(sourcePath)} (exit=${res.status}):\n${combined}`
  );
  if (warnAsError) {
    assert.equal(combined, '', `Expected 0 compiler diagnostics for ${path.basename(sourcePath)}, got:\n${combined}`);
  }
}

// ============================================================================
// Static Audit Helpers (JS lexical scanner + PS1 process-launch auditor)
// ============================================================================

function stripJsCommentsPreserveLines(source) {
  let out = '';
  let i = 0;
  let state = 'code'; // code | sq | dq | tpl | line | block
  let tplExprDepth = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === 'line') {
      if (ch === '\n') {
        out += '\n';
        state = 'code';
      } else {
        out += ' ';
      }
      i++;
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') {
        out += '  ';
        i += 2;
        state = 'code';
      } else {
        out += ch === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    if (state === 'sq' || state === 'dq') {
      const quote = state === 'sq' ? "'" : '"';
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) state = 'code';
      i++;
      continue;
    }
    if (state === 'tpl') {
      if (ch === '\\' && i + 1 < source.length) {
        out += ch + next;
        i += 2;
        continue;
      }
      if (ch === '`') {
        out += ch;
        state = 'code';
        i++;
        continue;
      }
      if (ch === '$' && next === '{') {
        out += '${';
        tplExprDepth++;
        state = 'code';
        i += 2;
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    // code state
    if (ch === '/' && next === '/') {
      out += '  ';
      i += 2;
      state = 'line';
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      state = 'block';
      continue;
    }
    if (ch === "'") {
      out += ch;
      state = 'sq';
      i++;
      continue;
    }
    if (ch === '"') {
      out += ch;
      state = 'dq';
      i++;
      continue;
    }
    if (ch === '`') {
      out += ch;
      state = 'tpl';
      i++;
      continue;
    }
    if (ch === '}' && tplExprDepth > 0) {
      out += ch;
      tplExprDepth--;
      state = 'tpl';
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function extractBalancedCall(text, openParenIdx) {
  let depth = 0;
  let i = openParenIdx;
  let state = 'code';
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (state === 'sq' || state === 'dq') {
      const quote = state === 'sq' ? "'" : '"';
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) state = 'code';
      i++;
      continue;
    }
    if (state === 'tpl') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') state = 'code';
      i++;
      continue;
    }
    if (ch === "'") {
      state = 'sq';
      i++;
      continue;
    }
    if (ch === '"') {
      state = 'dq';
      i++;
      continue;
    }
    if (ch === '`') {
      state = 'tpl';
      i++;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return { endIdx: i, text: text.slice(openParenIdx, i + 1) };
    }
    i++;
  }
  return { endIdx: text.length - 1, text: text.slice(openParenIdx) };
}

function splitTopLevelArgs(callTextWithParens) {
  const inner = callTextWithParens.slice(1, -1);
  const args = [];
  let cur = '';
  let p = 0;
  let b = 0;
  let c = 0;
  let state = 'code';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (state === 'sq' || state === 'dq' || state === 'tpl') {
      cur += ch;
      if (ch === '\\' && i + 1 < inner.length) {
        cur += inner[++i];
        continue;
      }
      if ((state === 'sq' && ch === "'") || (state === 'dq' && ch === '"') || (state === 'tpl' && ch === '`')) {
        state = 'code';
      }
      continue;
    }
    if (ch === "'") {
      state = 'sq';
      cur += ch;
      continue;
    }
    if (ch === '"') {
      state = 'dq';
      cur += ch;
      continue;
    }
    if (ch === '`') {
      state = 'tpl';
      cur += ch;
      continue;
    }
    if (ch === '(') p++;
    else if (ch === ')') p--;
    else if (ch === '[') b++;
    else if (ch === ']') b--;
    else if (ch === '{') c++;
    else if (ch === '}') c--;
    if (ch === ',' && p === 0 && b === 0 && c === 0) {
      args.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) args.push(cur.trim());
  return args;
}

function lineNumberAt(text, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < text.length; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

function enclosingFunctionName(cleanedSource, idx) {
  const before = cleanedSource.slice(Math.max(0, idx - 1800), idx);
  const fnMatches = [...before.matchAll(/(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g)];
  if (!fnMatches.length) return '<top-level>';
  return fnMatches[fnMatches.length - 1][1];
}

// Explicit, exact allowlist for intentional visible user-GUI launchers in mcp/*.mjs.
const ALLOWED_GUI_MJS_CALLS = new Map([
  ['browser-extension-install.mjs::openBrowserStore', 'Intentionally opens user browser extension store tab'],
  ['diagnostics.mjs::launch', 'Intentionally opens user File Explorer window (/select,<file>) for revealAndOpen'],
]);

function auditMjsSource(fileName, source) {
  const cleaned = stripJsCommentsPreserveLines(source);
  const cpImports = new Set();
  const importRe = /import\s*\{([^}]+)\}\s*from\s*['"](?:node:)?child_process['"]/g;
  for (const m of cleaned.matchAll(importRe)) {
    for (const part of m[1].split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const asMatch = /^(\w+)\s+as\s+(\w+)$/.exec(trimmed);
      const localName = asMatch ? asMatch[2] : trimmed;
      if (/^(spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)$/.test(asMatch ? asMatch[1] : trimmed)) {
        cpImports.add(localName);
      }
    }
  }
  if (cpImports.size === 0) return { audited: [], exempted: [], violations: [] };

  // Also track local parameter aliases defaulting to imported child_process functions (e.g. spawnImpl = spawn).
  const targetNames = new Set(cpImports);
  const aliasRe = /\b([A-Za-z_$][\w$]*)\s*=\s*(spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\b/g;
  for (const m of cleaned.matchAll(aliasRe)) {
    if (cpImports.has(m[2])) targetNames.add(m[1]);
  }

  const audited = [];
  const exempted = [];
  const violations = [];
  const namePattern = [...targetNames].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const callRe = new RegExp(`(?<![.\\w$])(${namePattern})\\s*\\(`, 'g');

  for (const m of cleaned.matchAll(callRe)) {
    const fnName = m[1];
    const startIdx = m.index;
    const prefix = cleaned.slice(Math.max(0, startIdx - 40), startIdx);
    // Skip declarations or string-literal contents (inside quotes).
    if (/\b(?:function|import|export)\s+$/.test(prefix)) continue;
    // Skip if inside single/double/backtick string on the same line (quick quote parity check).
    const lineStart = cleaned.lastIndexOf('\n', startIdx) + 1;
    const linePrefix = cleaned.slice(lineStart, startIdx);
    const singleQuotes = (linePrefix.match(/(?<!\\)'/g) || []).length;
    const doubleQuotes = (linePrefix.match(/(?<!\\)"/g) || []).length;
    if (singleQuotes % 2 === 1 || doubleQuotes % 2 === 1) continue;

    const openParenIdx = cleaned.indexOf('(', startIdx);
    const call = extractBalancedCall(cleaned, openParenIdx);
    const line = lineNumberAt(cleaned, startIdx);
    const ownerFn = enclosingFunctionName(cleaned, startIdx);
    const key = `${fileName}::${ownerFn}`;

    if (ALLOWED_GUI_MJS_CALLS.has(key)) {
      exempted.push({ file: `mcp/${fileName}`, line, fn: fnName, ownerFn, reason: ALLOWED_GUI_MJS_CALLS.get(key) });
      continue;
    }

    let hasWindowsHide = /\bwindowsHide\s*:\s*true\b/.test(call.text);
    if (!hasWindowsHide) {
      const args = splitTopLevelArgs(call.text);
      // Options argument can be passed via a local variable (e.g. `options` in server.mjs spawnBackend).
      const candidateVars = args.filter((a) => /^[A-Za-z_$][\w$]*$/.test(a));
      const lookback = cleaned.slice(Math.max(0, startIdx - 2400), startIdx);
      for (const v of candidateVars) {
        const declRe = new RegExp(`\\b(?:const|let|var)\\s+${v}\\s*=\\s*\\{[\\s\\S]*?\\bwindowsHide\\s*:\\s*true\\b`);
        if (declRe.test(lookback)) {
          hasWindowsHide = true;
          break;
        }
      }
    }

    const record = { file: `mcp/${fileName}`, line, fn: fnName, ownerFn };
    audited.push(record);
    if (!hasWindowsHide) {
      violations.push({ ...record, snippet: call.text.replace(/\s+/g, ' ').slice(0, 180) });
    }
  }

  return { audited, exempted, violations };
}

function auditPs1Source(fileName, source) {
  const lines = source.split(/\r?\n/);
  const audited = [];
  const exempted = [];
  const violations = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // 1. ProcessStartInfo construction blocks
    if (/(?:\[(?:System\.)?Diagnostics\.ProcessStartInfo\]::new\s*\(|New-Object\s+(?:System\.)?Diagnostics\.ProcessStartInfo\b)/i.test(trimmed)) {
      const windowBlock = lines.slice(idx, Math.min(lines.length, idx + 22)).join('\n');
      const hasCreateNoWindow = /\.CreateNoWindow\s*=\s*\$true\b/i.test(windowBlock);
      const hasNoShell = /\.UseShellExecute\s*=\s*\$false\b/i.test(windowBlock);
      const rec = { file: `scripts/${fileName}`, line: idx + 1, kind: 'ProcessStartInfo' };
      audited.push(rec);
      if (!hasCreateNoWindow || !hasNoShell) {
        violations.push({
          ...rec,
          reason: `Missing ${!hasCreateNoWindow ? 'CreateNoWindow=$true' : ''}${!hasCreateNoWindow && !hasNoShell ? ' and ' : ''}${!hasNoShell ? 'UseShellExecute=$false' : ''}`,
          snippet: trimmed.slice(0, 160),
        });
      }
    }

    // 2. Win32 CreateProcess(...) invocations (exclude extern DllImport declarations)
    if (/\bCreateProcess\s*\(/.test(trimmed) && !/\bextern\b/.test(trimmed)) {
      const windowBlock = lines.slice(idx, Math.min(lines.length, idx + 6)).join(' ');
      const hasNoWindowFlag = /\bCREATE_NO_WINDOW\b|0x0*8000000\b/i.test(windowBlock);
      const rec = { file: `scripts/${fileName}`, line: idx + 1, kind: 'CreateProcess' };
      audited.push(rec);
      if (!hasNoWindowFlag) {
        violations.push({
          ...rec,
          reason: 'CreateProcess missing CREATE_NO_WINDOW (0x08000000)',
          snippet: windowBlock.replace(/\s+/g, ' ').slice(0, 180),
        });
      }
    }

    // 3. Start-Process invocations
    if (/\bStart-Process\b/i.test(trimmed)) {
      const isRestartExplorerGui =
        fileName === 'restart-dsh.ps1' && /explorer\.exe/i.test(trimmed) && /\$Executable/.test(trimmed);
      if (isRestartExplorerGui) {
        exempted.push({
          file: `scripts/${fileName}`,
          line: idx + 1,
          kind: 'Start-Process',
          reason: 'Intentionally relaunches visible DSH Desktop GUI via explorer.exe',
        });
        continue;
      }
      const rec = { file: `scripts/${fileName}`, line: idx + 1, kind: 'Start-Process' };
      audited.push(rec);
      if (!/-WindowStyle\s+Hidden\b/i.test(trimmed)) {
        violations.push({
          ...rec,
          reason: 'Start-Process missing -WindowStyle Hidden',
          snippet: trimmed.slice(0, 160),
        });
      }
    }
  }

  return { audited, exempted, violations };
}

// ============================================================================
// Main Execution
// ============================================================================

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-w5-qa-multimon-acl-noflash-'));
const summary = {
  passed: false,
  suite1_multimonNegativeAndDpi: {},
  suite2_privateTempNtfsAcl: {},
  suite3_zeroFlashStaticAndDynamic: {},
};

try {
  // ==========================================================================
  // SUITE 1: Multi-Monitor Negative Coordinates (x<0 / y<0) & Mixed-DPI Edges
  // ==========================================================================

  // 1A. buildVisualRegionClip / mapVisualPointToScreen / mapVisualBoxToScreen zero-drift round-trip
  {
    const screenGeometries = [
      { label: 'top-left-negative-1080p', bounds: { x: -1920, y: -1080, width: 1920, height: 1080 } },
      { label: 'left-negative-1440p', bounds: { x: -2560, y: 0, width: 2560, height: 1440 } },
      { label: 'top-negative-1080p', bounds: { x: 0, y: -1080, width: 1920, height: 1080 } },
      { label: 'spanning-negative-and-primary', bounds: { x: -1920, y: -540, width: 3840, height: 1080 } },
    ];
    const regions = [
      [0, 0, 1, 1],
      [0.25, 0.25, 0.75, 0.75],
      [0.125, 0.25, 0.625, 0.75],
      [0, 0, 0.5, 0.5],
      [0.5, 0.5, 1, 1],
    ];
    const scales = [0.5, 1, 2];

    let roundTripPointsChecked = 0;
    let roundTripBoxesChecked = 0;

    for (const { label, bounds } of screenGeometries) {
      for (const region of regions) {
        const screenClip = buildVisualRegionClip(region, bounds);
        const windowClip = buildVisualRegionClip(region, bounds, { space: 'window' });
        assert.ok(screenClip && windowClip, `${label} region ${JSON.stringify(region)} clip must succeed`);
        assert.ok(Object.values(screenClip).every(Number.isInteger), `${label} screenClip must be integers`);
        assert.ok(Object.values(windowClip).every(Number.isInteger), `${label} windowClip must be integers`);

        // Screen space = window origin + window-local clip
        assert.equal(screenClip.x, bounds.x + windowClip.x, `${label} screenClip.x mismatch`);
        assert.equal(screenClip.y, bounds.y + windowClip.y, `${label} screenClip.y mismatch`);
        assert.equal(screenClip.width, windowClip.width, `${label} clip width mismatch`);
        assert.equal(screenClip.height, windowClip.height, `${label} clip height mismatch`);

        // Clip must stay strictly within window bounds
        assert.ok(screenClip.x >= bounds.x && screenClip.x + screenClip.width <= bounds.x + bounds.width);
        assert.ok(screenClip.y >= bounds.y && screenClip.y + screenClip.height <= bounds.y + bounds.height);

        for (const scale of scales) {
          // Pick exact even offsets inside clip so 0.5x/1x/2x projection is exact integer-to-integer (0 drift).
          const sampleOffsets = [
            { dx: 0, dy: 0 },
            { dx: Math.floor(screenClip.width / 4) * 2, dy: Math.floor(screenClip.height / 4) * 2 },
            { dx: Math.max(0, Math.floor((screenClip.width - 2) / 2) * 2), dy: Math.max(0, Math.floor((screenClip.height - 2) / 2) * 2) },
          ];
          for (const { dx, dy } of sampleOffsets) {
            const origPt = { x: screenClip.x + dx, y: screenClip.y + dy };
            const localPt = { x: dx * scale, y: dy * scale };
            const mappedFromOrigin = mapVisualPointToScreen(localPt, {
              origin: { x: screenClip.x, y: screenClip.y },
              imageScale: scale,
            });
            const mappedFromBounds = mapVisualPointToScreen(localPt, {
              bounds: screenClip,
              imageScale: scale,
            });
            assert.deepEqual(
              mappedFromOrigin,
              origPt,
              `${label} scale=${scale} point round-trip drift: got ${JSON.stringify(mappedFromOrigin)} expected ${JSON.stringify(origPt)}`
            );
            assert.deepEqual(mappedFromBounds, origPt, `${label} scale=${scale} bounds-fallback point drift`);
            assert.ok(Number.isInteger(mappedFromOrigin.x) && Number.isInteger(mappedFromOrigin.y));
            roundTripPointsChecked++;
          }

          const bw = Math.max(4, Math.floor(screenClip.width / 8) * 2);
          const bh = Math.max(4, Math.floor(screenClip.height / 8) * 2);
          const bx = screenClip.x + Math.floor(screenClip.width / 8) * 2;
          const by = screenClip.y + Math.floor(screenClip.height / 8) * 2;
          const origBox = { x: bx, y: by, width: bw, height: bh };
          const localBox = {
            x: (bx - screenClip.x) * scale,
            y: (by - screenClip.y) * scale,
            width: bw * scale,
            height: bh * scale,
          };
          const mappedBox = mapVisualBoxToScreen(localBox, {
            origin: { x: screenClip.x, y: screenClip.y },
            imageScale: scale,
          });
          assert.deepEqual(
            mappedBox,
            origBox,
            `${label} scale=${scale} box round-trip drift: got ${JSON.stringify(mappedBox)} expected ${JSON.stringify(origBox)}`
          );
          assert.ok(Object.values(mappedBox).every(Number.isInteger));
          roundTripBoxesChecked++;
        }
      }

      // Edge sliver clamping inside negative-origin displays (>= 4x4 physical pixels, never escapes window)
      const tlSliver = buildVisualRegionClip([0, 0, 0.0005, 0.0005], bounds);
      const brSliver = buildVisualRegionClip([0.9995, 0.9995, 1, 1], bounds);
      assert.deepEqual(tlSliver, { x: bounds.x, y: bounds.y, width: 4, height: 4 });
      assert.deepEqual(brSliver, {
        x: bounds.x + bounds.width - 4,
        y: bounds.y + bounds.height - 4,
        width: 4,
        height: 4,
      });
    }

    // End-to-end VisualControls observe -> resolve('click') on negative top-left screen (-1920, -1080) at 0.5x & 2x
    for (const scale of [0.5, 2]) {
      const winBounds = { x: -1920, y: -1080, width: 1920, height: 1080 };
      const region = [0.25, 0.25, 0.75, 0.75]; // physical clip: { x: -1440, y: -810, width: 960, height: 540 }
      const expectedClip = buildVisualRegionClip(region, winBounds);
      assert.deepEqual(expectedClip, { x: -1440, y: -810, width: 960, height: 540 });

      const imgW = Math.round(expectedClip.width * scale);
      const imgH = Math.round(expectedClip.height * scale);
      const png = renderSolidPng(imgW, imgH, [32, 80, 144]);
      const target = { nativeWindowHandle: 4000 + Math.round(scale * 10), processId: 5000 };
      const vc = new VisualControls(
        {
          parse: async (_bytes, passedRegion) => {
            assert.equal(passedRegion, undefined, 'pre-cropped negative-screen frame must not be double-cropped');
            return {
              device: 'cpu',
              // bbox [0.25..0.5, 0.25..0.5] in clip [-1440..(-480), -810..(-270)]:
              // physical box = { x: -1200, y: -675, width: 240, height: 135 }
              controls: [{ bbox: [0.25, 0.25, 0.5, 0.5], name: `NegBtn_${scale}x` }],
            };
          },
        },
        async () => ({
          windowObservation: { hwnd: target.nativeWindowHandle, processId: target.processId, token: `tok-${scale}` },
          screenshot: {
            method: 'screen-region',
            bounds: expectedClip,
            origin: { x: expectedClip.x, y: expectedClip.y },
            sourceBounds: winBounds,
            clip: expectedClip,
            imageScale: scale,
            width: imgW,
            height: imgH,
            base64: png.toString('base64'),
          },
        })
      );
      const obs = await vc.observe({ tree: { controlType: 'Window', boundingBox: winBounds } }, target, undefined, region, false, true);
      assert.equal(obs.status, 'ready');
      const ctrl = obs.controls[0];
      assert.deepEqual(ctrl.boundingBox, { x: -1200, y: -675, width: 240, height: 135 });
      const resolved = await vc.resolve('click', { elementId: ctrl.id });
      assert.equal(resolved.args.x, -1200 + 120);
      assert.equal(resolved.args.y, -675 + 67);
      assert.ok(Number.isInteger(resolved.args.x) && Number.isInteger(resolved.args.y));
    }

    summary.suite1_multimonNegativeAndDpi.visualRoundTrip = {
      geometries: screenGeometries.length,
      scales,
      roundTripPointsChecked,
      roundTripBoxesChecked,
      zeroDrift: true,
    };
  }

  // 1B. Native C# ClampRectToWorkArea (windows-takeover.cs) + ClampWindowPosition / MakeLParam /
  //     Convert-Rect / Get-DisplayCoordinateSummary (windows-uia.ps1) + live persistent move_window
  const cscExe = locateCsc();
  {
    const takeoverDll = path.join(root, 'wcu-takeover-qa.dll');
    compileCSharp(cscExe, takeoverCsPath, takeoverDll, {
      target: 'library',
      references: ['System.Windows.Forms.dll', 'System.Drawing.dll', 'System.Web.Extensions.dll', 'System.Core.dll'],
      warnAsError: true,
    });

    // Extract real $script:WcuCs C# block from scripts/windows-uia.ps1 and compile into isolated temp DLL.
    const uiaSource = await readFile(uiaScriptPath, 'utf8');
    const csStartMarker = "$script:WcuCs = @'\n";
    const csStartMarkerCrlf = "$script:WcuCs = @'\r\n";
    let csStartIdx = uiaSource.indexOf(csStartMarkerCrlf);
    let markerLen = csStartMarkerCrlf.length;
    if (csStartIdx < 0) {
      csStartIdx = uiaSource.indexOf(csStartMarker);
      markerLen = csStartMarker.length;
    }
    assert.ok(csStartIdx >= 0, 'Could not locate $script:WcuCs block in scripts/windows-uia.ps1');
    const csBodyStart = csStartIdx + markerLen;
    const csEndMatch = /\r?\n'@\r?\n/.exec(uiaSource.slice(csBodyStart));
    assert.ok(csEndMatch, 'Could not locate closing here-string for $script:WcuCs');
    const uiaCsSource = uiaSource.slice(csBodyStart, csBodyStart + csEndMatch.index);
    const uiaCsPath = path.join(root, 'wcu-uia-native-extracted.cs');
    const uiaDll = path.join(root, 'wcu-uia-native-qa.dll');
    await writeFile(uiaCsPath, uiaCsSource, 'utf8');
    compileCSharp(cscExe, uiaCsPath, uiaDll, {
      target: 'library',
      references: ['System.dll', 'System.Core.dll'],
      warnAsError: false,
    });

    const geomHarnessPath = path.join(root, 'multimon-clamp-harness.ps1');
    const geomHarness = `
param([string]$TakeoverDll, [string]$UiaDll, [string]$UiaScript)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($UiaDll))
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($TakeoverDll))
# Set Per-Monitor V2 DPI awareness BEFORE querying physical work areas.
try { [void][WindowsComputerUseNative]::SetProcessDpiAwarenessContext([IntPtr]::new(-4)) } catch {}
Add-Type -AssemblyName System.Windows.Forms

# Parse real functions from scripts/windows-uia.ps1 via PowerShell AST
$source = [IO.File]::ReadAllText($UiaScript, [Text.Encoding]::UTF8)
$tokens = $null; $parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw "windows-uia.ps1 parse errors: $($parseErrors.Count)" }
foreach ($fn in @('Invoke-Safe', 'Convert-Rect', 'Get-DisplayCoordinateSummary')) {
  $node = $ast.Find({ param($item) $item -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $item.Name -eq $fn }, $true)
  if (-not $node) { throw "Missing function $fn in windows-uia.ps1" }
  Invoke-Expression $node.Extent.Text
}

function RectInfo([System.Drawing.Rectangle]$r) {
  return [ordered]@{
    x = [int]$r.X; y = [int]$r.Y; width = [int]$r.Width; height = [int]$r.Height
    centerX = [int][Math]::Round($r.X + ($r.Width / 2.0))
    centerY = [int][Math]::Round($r.Y + ($r.Height / 2.0))
  }
}

# --- 1. DshTakeover.Host.ClampRectToWorkArea & ResolveHostRestoreBounds ---
$primaryOnly = [System.Drawing.Rectangle[]]@([System.Drawing.Rectangle]::new(0, 0, 1920, 1040))
$triDisplay = [System.Drawing.Rectangle[]]@(
  [System.Drawing.Rectangle]::new(-1920, 0, 1920, 1040),
  [System.Drawing.Rectangle]::new(0, -1080, 1920, 1040),
  [System.Drawing.Rectangle]::new(0, 0, 2560, 1400)
)
$lShaped = [System.Drawing.Rectangle[]]@(
  [System.Drawing.Rectangle]::new(-1920, 0, 1920, 1040),
  [System.Drawing.Rectangle]::new(0, -1080, 1920, 1040)
)

$takeoverCases = [ordered]@{
  orphanLeft = RectInfo ([DshTakeover.Host]::ClampRectToWorkArea([System.Drawing.Rectangle]::new(-4800, 120, 361, 241), $primaryOnly))
  orphanTop = RectInfo ([DshTakeover.Host]::ClampRectToWorkArea([System.Drawing.Rectangle]::new(240, -2400, 361, 241), $primaryOnly))
  orphanTopLeft = RectInfo ([DshTakeover.Host]::ClampRectToWorkArea([System.Drawing.Rectangle]::new(-3200, -1800, 401, 301), $primaryOnly))
  orphanBottomRight = RectInfo ([DshTakeover.Host]::ClampRectToWorkArea([System.Drawing.Rectangle]::new(6400, 3200, 361, 241), $primaryOnly))
  oversized = RectInfo ([DshTakeover.Host]::ClampRectToWorkArea([System.Drawing.Rectangle]::new(-500, -500, 3000, 2000), $primaryOnly))
  activeLeftNegKept = RectInfo ([DshTakeover.Host]::ClampRectToWorkArea([System.Drawing.Rectangle]::new(-1500, 120, 361, 241), $triDisplay))
  activeTopNegKept = RectInfo ([DshTakeover.Host]::ClampRectToWorkArea([System.Drawing.Rectangle]::new(300, -800, 361, 241), $triDisplay))
  lShapedHolePulled = RectInfo ([DshTakeover.Host]::ClampRectToWorkArea([System.Drawing.Rectangle]::new(-1800, -900, 361, 241), $lShaped))
  hostRestoreOrphan = RectInfo ([DshTakeover.Host]::ResolveHostRestoreBounds([System.Drawing.Rectangle]::new(-3200, -1400, 1001, 701), $primaryOnly))
}

# --- 2. WindowsComputerUseNative.ClampWindowPosition against real active displays ---
$liveMonitors = [System.Windows.Forms.Screen]::AllScreens | ForEach-Object {
  $w = $_.WorkingArea
  [ordered]@{ primary = $_.Primary; left = [int]$w.Left; top = [int]$w.Top; right = [int]$w.Right; bottom = [int]$w.Bottom; width = [int]$w.Width; height = [int]$w.Height }
}
$primaryWork = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$clampInputs = @(
  @{ name = 'orphanTopLeft'; x = -99999; y = -99999; w = 501; h = 363 }
  @{ name = 'orphanFarLeft'; x = -32000; y = 120; w = 401; h = 301 }
  @{ name = 'orphanFarTop'; x = 120; y = -32000; w = 401; h = 301 }
  @{ name = 'orphanFarBottomRight'; x = 99999; y = 99999; w = 501; h = 363 }
  @{ name = 'onScreenUnchanged'; x = [int]($primaryWork.Left + 80); y = [int]($primaryWork.Top + 80); w = 501; h = 363 }
)
$uiaClampCases = [ordered]@{}
foreach ($c in $clampInputs) {
  $vec = [WindowsComputerUseNative]::ClampWindowPosition($c.x, $c.y, $c.w, $c.h)
  $nx = [int]$vec[0]; $ny = [int]$vec[1]; $flag = [int]$vec[2]
  $uiaClampCases[$c.name] = [ordered]@{
    x = $nx; y = $ny; width = $c.w; height = $c.h; clamped = ($flag -ne 0)
    centerX = [int][Math]::Round($nx + ($c.w / 2.0))
    centerY = [int][Math]::Round($ny + ($c.h / 2.0))
  }
}

# --- 3. Convert-Rect integer centerX/centerY on negative odd/fractional rects ---
$rectNegOdd = Convert-Rect ([pscustomobject]@{ IsEmpty=$false; X=-1920.0; Y=-1080.0; Width=501.0; Height=363.0 })
$rectNegFrac = Convert-Rect ([pscustomobject]@{ IsEmpty=$false; X=-777.4; Y=-333.6; Width=101.2; Height=55.8 })

# --- 4. MakeLParam negative signed-16-bit packing (no high-32-bit sign extension) ---
$lp1 = [WindowsComputerUseNative]::MakeLParam(-1200, -400).ToInt64()
$lp2 = [WindowsComputerUseNative]::MakeLParam(-1920, -1080).ToInt64()
$lp3 = [WindowsComputerUseNative]::MakeLParam(-1, -1).ToInt64()

# --- 5. Get-DisplayCoordinateSummary on 3-monitor negative mixed-DPI topology ---
$mixedTri = Get-DisplayCoordinateSummary -VirtualScreen @{ x=-1920; y=-1080; width=4480; height=2520 } -RawMonitors @(
  [pscustomobject]@{ Primary=$false; X=-1920; Y=0;     Width=1920; Height=1080; Dpi=96 },
  [pscustomobject]@{ Primary=$false; X=0;     Y=-1080; Width=1920; Height=1080; Dpi=144 },
  [pscustomobject]@{ Primary=$true;  X=0;     Y=0;     Width=2560; Height=1440; Dpi=120 }
) -DpiAwareness 'per-monitor-v2'

function UnpackSigned16([int64]$word) {
  return [int][BitConverter]::ToInt16([BitConverter]::GetBytes([uint16]($word -band 0xFFFF)), 0)
}

[ordered]@{
  takeoverCases = $takeoverCases
  liveMonitors = @($liveMonitors)
  uiaClampCases = $uiaClampCases
  rectNegOdd = $rectNegOdd
  rectNegFrac = $rectNegFrac
  makeLParam = @{
    neg1200_neg400 = @{ raw = $lp1; lo = (UnpackSigned16 $lp1); hi = (UnpackSigned16 ($lp1 -shr 16)); upper32 = [int64]($lp1 -shr 32) }
    neg1920_neg1080 = @{ raw = $lp2; lo = (UnpackSigned16 $lp2); hi = (UnpackSigned16 ($lp2 -shr 16)); upper32 = [int64]($lp2 -shr 32) }
    neg1_neg1 = @{ raw = $lp3; lo = (UnpackSigned16 $lp3); hi = (UnpackSigned16 ($lp3 -shr 16)); upper32 = [int64]($lp3 -shr 32) }
  }
  mixedTri = $mixedTri
} | ConvertTo-Json -Depth 10 -Compress
`;
    await writeFile(geomHarnessPath, '\ufeff' + geomHarness, 'utf8');
    const geomRun = await execFileAsync(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        geomHarnessPath,
        '-TakeoverDll',
        takeoverDll,
        '-UiaDll',
        uiaDll,
        '-UiaScript',
        uiaScriptPath,
      ],
      { timeout: 45000 }
    );
    const geom = JSON.parse(geomRun.stdout.trim());

    // Assert ClampRectToWorkArea disconnected orphan cases pull strictly inside [0, 0, 1920, 1040]
    for (const key of ['orphanLeft', 'orphanTop', 'orphanTopLeft', 'orphanBottomRight', 'oversized', 'hostRestoreOrphan']) {
      const r = geom.takeoverCases[key];
      assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.width <= 1920 && r.y + r.height <= 1040, `takeover.${key} outside primary work area: ${JSON.stringify(r)}`);
      assert.ok(Number.isInteger(r.centerX) && Number.isInteger(r.centerY), `takeover.${key} centers must be integer`);
    }
    assert.deepEqual(
      { x: geom.takeoverCases.orphanLeft.x, y: geom.takeoverCases.orphanLeft.y },
      { x: 0, y: 120 }
    );
    assert.deepEqual(
      { x: geom.takeoverCases.orphanTop.x, y: geom.takeoverCases.orphanTop.y },
      { x: 240, y: 0 }
    );
    assert.deepEqual(
      { x: geom.takeoverCases.orphanTopLeft.x, y: geom.takeoverCases.orphanTopLeft.y },
      { x: 0, y: 0 }
    );
    assert.deepEqual(
      { x: geom.takeoverCases.oversized.width, y: geom.takeoverCases.oversized.height },
      { x: 1920, y: 1040 }
    );
    // Active negative displays keep their negative coordinates untouched
    assert.equal(geom.takeoverCases.activeLeftNegKept.x, -1500);
    assert.equal(geom.takeoverCases.activeLeftNegKept.y, 120);
    assert.equal(geom.takeoverCases.activeTopNegKept.x, 300);
    assert.equal(geom.takeoverCases.activeTopNegKept.y, -800);
    // L-shaped hole (-1800, -900) must snap into one of the two real work areas (left or top)
    {
      const hole = geom.takeoverCases.lShapedHolePulled;
      const inLeft = hole.x >= -1920 && hole.x + hole.width <= 0 && hole.y >= 0 && hole.y + hole.height <= 1040;
      const inTop = hole.x >= 0 && hole.x + hole.width <= 1920 && hole.y >= -1080 && hole.y + hole.height <= -40;
      assert.ok(inLeft || inTop, `L-shaped hole rect must pull into real display work area, got ${JSON.stringify(hole)}`);
    }

    // Assert WindowsComputerUseNative.ClampWindowPosition pulls all orphan coordinates into a real active work area
    const intersectsUsableWorkArea = (box, monitors) => {
      const minVisW = Math.min(box.width, 120);
      const minVisH = Math.min(box.height, 48);
      return monitors.some((m) => {
        const iw = Math.min(box.x + box.width, m.right) - Math.max(box.x, m.left);
        const ih = Math.min(box.y + box.height, m.bottom) - Math.max(box.y, m.top);
        return iw >= minVisW && ih >= minVisH && box.y >= m.top;
      });
    };
    for (const key of ['orphanTopLeft', 'orphanFarLeft', 'orphanFarTop', 'orphanFarBottomRight']) {
      const c = geom.uiaClampCases[key];
      assert.equal(c.clamped, true, `ClampWindowPosition.${key} must report clamped=true`);
      assert.ok(
        intersectsUsableWorkArea(c, geom.liveMonitors),
        `ClampWindowPosition.${key} must land in an active work area: ${JSON.stringify(c)} vs ${JSON.stringify(geom.liveMonitors)}`
      );
      assert.ok(Number.isInteger(c.centerX) && Number.isInteger(c.centerY), `ClampWindowPosition.${key} center must be integer`);
    }
    assert.equal(geom.uiaClampCases.onScreenUnchanged.clamped, false, 'On-screen window must not be spuriously clamped');

    // Assert Convert-Rect strictly produces integers for negative odd/fractional rects
    assert.deepEqual(geom.rectNegOdd, { x: -1920, y: -1080, width: 501, height: 363, centerX: -1670, centerY: -898 });
    assert.ok(Object.values(geom.rectNegOdd).every(Number.isInteger));
    assert.ok(Object.values(geom.rectNegFrac).every(Number.isInteger));

    // Assert MakeLParam negative packing (no 64-bit sign extension)
    assert.deepEqual(geom.makeLParam.neg1200_neg400, {
      raw: geom.makeLParam.neg1200_neg400.raw,
      lo: -1200,
      hi: -400,
      upper32: 0,
    });
    assert.deepEqual(geom.makeLParam.neg1920_neg1080, {
      raw: geom.makeLParam.neg1920_neg1080.raw,
      lo: -1920,
      hi: -1080,
      upper32: 0,
    });
    assert.deepEqual(geom.makeLParam.neg1_neg1, {
      raw: 0xffffffff,
      lo: -1,
      hi: -1,
      upper32: 0,
    });

    // Assert 3-monitor negative mixed-DPI summary
    assert.equal(geom.mixedTri.coordinateSpace, 'physical-pixels');
    assert.equal(geom.mixedTri.mixedDpi, true);
    assert.equal(geom.mixedTri.virtualScreenLogical, undefined, 'Mixed-DPI 3-monitor negative topology must omit virtualScreenLogical');
    assert.equal(geom.mixedTri.dpiScale, 1.25);
    assert.deepEqual(
      geom.mixedTri.monitors.map((m) => ({ x: m.physical.x, y: m.physical.y, dpiScale: m.dpiScale })),
      [
        { x: -1920, y: 0, dpiScale: 1 },
        { x: 0, y: -1080, dpiScale: 1.5 },
        { x: 0, y: 0, dpiScale: 1.25 },
      ]
    );

    // Live persistent windows-uia.ps1 move_window on an isolated non-activating odd-sized WinForms fixture
    const liveDir = path.join(root, 'live-clamp');
    await mkdir(path.join(liveDir, 'control'), { recursive: true });
    makePrivateTemp(liveDir);
    const fixtureScriptPath = path.join(liveDir, 'odd-fixture.ps1');
    const fixtureQuitFlag = path.join(liveDir, 'quit.flag');
    await writeFile(
      fixtureScriptPath,
      '\ufeff' +
        `param([string]$QuitFlag)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public class W5QaNoActivateForm : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
}
'@
[void][W5QaNoActivateForm]::SetProcessDpiAwarenessContext([IntPtr](-4))
$form = New-Object W5QaNoActivateForm
$form.Text = 'WCU QA Clamp Fixture'
$form.Width = 501; $form.Height = 363
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object System.Drawing.Point 140, 120
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 50
$timer.Add_Tick({ if ([IO.File]::Exists($QuitFlag)) { $form.Close() } })
$form.Add_Shown({
  [Console]::WriteLine((@{ ready=$true; hwnd=$form.Handle.ToInt64(); pid=$PID } | ConvertTo-Json -Compress))
  $timer.Start()
})
[System.Windows.Forms.Application]::Run($form)
$timer.Dispose(); $form.Dispose()
`,
      'utf8'
    );

    const liveEnv = buildPs51Env(process.env, {
      TEMP: liveDir,
      TMP: liveDir,
      WCU_CONTROL_DIR: path.join(liveDir, 'control'),
      WCU_INDICATOR: '0',
      WCU_TEST_NO_TAKEOVER: '1',
    });
    const fixtureProc = spawn(
      powershell,
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-STA', '-File', fixtureScriptPath, fixtureQuitFlag],
      { env: liveEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const uiaProc = spawn(
      powershell,
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-STA', '-File', uiaScriptPath, '-Persistent'],
      { env: liveEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );

    let fixtureReady = null;
    let fixtureErr = '';
    let fixtureBuf = '';
    fixtureProc.stderr.on('data', (c) => (fixtureErr += c.toString('utf8')));
    fixtureProc.stdout.on('data', (c) => {
      fixtureBuf += c.toString('utf8');
      let nl;
      while ((nl = fixtureBuf.indexOf('\n')) >= 0) {
        const line = fixtureBuf.slice(0, nl).trim();
        fixtureBuf = fixtureBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.ready) fixtureReady = msg;
        } catch {}
      }
    });

    let uiaBuf = '';
    let uiaErr = '';
    let uiaReadyResolve;
    const uiaReady = new Promise((resolve, reject) => {
      uiaReadyResolve = { resolve, reject };
    });
    const pendingUia = new Map();
    let uiaSeq = 1;
    uiaProc.stderr.on('data', (c) => (uiaErr += c.toString('utf8')));
    uiaProc.stdout.on('data', (c) => {
      uiaBuf += c.toString('utf8');
      let nl;
      while ((nl = uiaBuf.indexOf('\n')) >= 0) {
        const line = uiaBuf.slice(0, nl).trim();
        uiaBuf = uiaBuf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.type === 'ready') {
          uiaReadyResolve.resolve(msg);
          continue;
        }
        if (msg.id && pendingUia.has(msg.id)) {
          const slot = pendingUia.get(msg.id);
          pendingUia.delete(msg.id);
          slot.resolve(msg);
        }
      }
    });
    uiaProc.on('exit', (code) => {
      const err = new Error(`windows-uia.ps1 exited early (code=${code}): ${uiaErr}`);
      uiaReadyResolve.reject(err);
      for (const slot of pendingUia.values()) slot.reject(err);
      pendingUia.clear();
    });

    const callUia = async (action, args) => {
      await uiaReady;
      const id = uiaSeq++;
      const p = new Promise((resolve, reject) => pendingUia.set(id, { resolve, reject }));
      uiaProc.stdin.write(JSON.stringify({ id, action, args }) + '\n');
      return await p;
    };

    try {
      await uiaReady;
      for (let i = 0; i < 150 && !fixtureReady; i++) {
        assert.equal(fixtureProc.exitCode, null, `Live clamp fixture exited early: ${fixtureErr}`);
        await delay(50);
      }
      assert.ok(fixtureReady, `Live clamp fixture timed out: ${fixtureErr}`);

      const orphanMoves = [
        { label: 'neg-orphan', x: -99999, y: -99999 },
        { label: 'pos-neg-orphan', x: 99999, y: -50000 },
      ];
      for (const mv of orphanMoves) {
        const res = await callUia('move_window', { nativeWindowHandle: fixtureReady.hwnd, x: mv.x, y: mv.y });
        assert.equal(res.ok, true, `move_window(${mv.label}) failed: ${JSON.stringify(res)}`);
        assert.equal(res.moved, true);
        assert.equal(res.clamped, true, `move_window(${mv.label}) must clamp disconnected orphan coords`);
        assert.ok(res.boundingBox, `move_window(${mv.label}) must return updated boundingBox`);
        assert.ok(
          Number.isInteger(res.boundingBox.centerX) && Number.isInteger(res.boundingBox.centerY),
          `move_window(${mv.label}) centerX/centerY must be strict integers: ${JSON.stringify(res.boundingBox)}`
        );
        assert.ok(
          intersectsUsableWorkArea(res.boundingBox, geom.liveMonitors),
          `move_window(${mv.label}) boundingBox must sit inside active work area: ${JSON.stringify(res.boundingBox)}`
        );
      }
    } finally {
      await writeFile(fixtureQuitFlag, 'quit', 'utf8').catch(() => {});
      try {
        uiaProc.stdin.end();
      } catch {}
      for (let i = 0; i < 40 && (fixtureProc.exitCode === null || uiaProc.exitCode === null); i++) await delay(50);
      if (fixtureProc.exitCode === null) fixtureProc.kill();
      if (uiaProc.exitCode === null) uiaProc.kill();
    }

    // Offline HTML turn report negative-origin highlight box normalization into [0%, 100%]
    const sampleShotPath = path.join(root, 'neg-monitor-shot.png');
    await writeFile(sampleShotPath, renderSolidPng(32, 18, [20, 40, 80]));
    const negReportHtml = generateOfflineTurnReportHtml(
      {
        sessionId: 'qa-neg-mon',
        turnId: 'turn-1',
        steps: [
          {
            tool: 'windows_computer_use_click',
            lane: 'desktop',
            ok: true,
            viewport: { x: -1920, y: -1080, width: 1920, height: 1080 },
            targetBox: { x: -1520, y: -880, width: 200, height: 100 },
            screenshotPath: sampleShotPath,
          },
        ],
      },
      { allowedImageDirs: [root] }
    );
    // (-1520 - (-1920)) / 1920 = 20.83%, (-880 - (-1080)) / 1080 = 18.52%
    assert.match(negReportHtml, /left:20\.83%/, 'Negative-origin turn report box left% must normalize to 20.83%');
    assert.match(negReportHtml, /top:18\.52%/, 'Negative-origin turn report box top% must normalize to 18.52%');
    assert.doesNotMatch(negReportHtml, /left:-\d|top:-\d/, 'Turn report highlight box must never contain negative CSS percentages');

    summary.suite1_multimonNegativeAndDpi.nativeClampingAndMixedDpi = {
      takeoverClampCases: Object.keys(geom.takeoverCases).length,
      uiaClampCases: Object.keys(geom.uiaClampCases).length,
      liveMoveWindowClampedWithIntegerCenters: true,
      makeLParamSigned16BitSafe: true,
      mixedDpiOmitsVirtualScreenLogical: true,
      turnReportNegHighlightNormalized: true,
    };
  }

  // ==========================================================================
  // SUITE 2: Private Temp Directory NTFS ACL Strict Verification
  // ==========================================================================
  {
    const inspectAcl = async (targetPath) => {
      const psScript = `
$ErrorActionPreference = 'Stop'
$currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$acl = Get-Acl -LiteralPath $env:WCU_ACL_TARGET
$rules = @($acl.Access | ForEach-Object {
  $sidObj = $null
  try { $sidObj = $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]) } catch {}
  $sid = if ($sidObj) { $sidObj.Value } else { [string]$_.IdentityReference }
  $rights = [int]$_.FileSystemRights
  # Any write/modify/full/append/delete/change-perm bit in FileSystemRights
  $writeMask = [int]([Security.AccessControl.FileSystemRights]::Write -bor [Security.AccessControl.FileSystemRights]::Modify -bor [Security.AccessControl.FileSystemRights]::FullControl -bor [Security.AccessControl.FileSystemRights]::CreateFiles -bor [Security.AccessControl.FileSystemRights]::AppendData -bor [Security.AccessControl.FileSystemRights]::WriteData -bor [Security.AccessControl.FileSystemRights]::Delete -bor [Security.AccessControl.FileSystemRights]::ChangePermissions -bor [Security.AccessControl.FileSystemRights]::TakeOwnership)
  [ordered]@{
    identity = [string]$_.IdentityReference
    sid = $sid
    type = [string]$_.AccessControlType
    rights = [string]$_.FileSystemRights
    rightsMask = $rights
    hasWrite = (($rights -band $writeMask) -ne 0)
    isInherited = [bool]$_.IsInherited
    inheritanceFlags = [string]$_.InheritanceFlags
    propagationFlags = [string]$_.PropagationFlags
  }
})
[ordered]@{
  currentUserSid = $currentSid
  areAccessRulesProtected = [bool]$acl.AreAccessRulesProtected
  rules = $rules
} | ConvertTo-Json -Depth 6 -Compress
`;
      const { stdout } = await execFileAsync(
        powershell,
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
        { env: buildPs51Env(process.env, { WCU_ACL_TARGET: targetPath }), timeout: 20000 }
      );
      return JSON.parse(stdout.trim());
    };

    const allowedSidsFor = (currentUserSid) =>
      new Set([
        currentUserSid,
        'S-1-5-18', // NT AUTHORITY\SYSTEM
        'S-1-5-32-544', // BUILTIN\Administrators
      ]);
    const forbiddenWideSids = new Set([
      'S-1-1-0', // Everyone
      'S-1-5-11', // Authenticated Users
      'S-1-5-32-545', // BUILTIN\Users
      'S-1-5-32-546', // BUILTIN\Guests
      'S-1-5-7', // ANONYMOUS LOGON
    ]);

    // 2A. Positive control: fresh directory inherits parent ACL before makePrivateTemp
    const privateDir = path.join(root, 'acl-private-dir');
    await mkdir(privateDir, { recursive: true });
    const beforeAcl = await inspectAcl(privateDir);
    assert.equal(beforeAcl.areAccessRulesProtected, false, 'Fresh temp subdir should initially inherit parent ACL');

    // Apply makePrivateTemp and verify via real PowerShell Get-Acl
    makePrivateTemp(privateDir);
    const afterAcl = await inspectAcl(privateDir);
    const allowedSids = allowedSidsFor(afterAcl.currentUserSid);

    assert.equal(afterAcl.areAccessRulesProtected, true, 'makePrivateTemp must disable NTFS ACL inheritance (AreAccessRulesProtected=true)');
    assert.ok(afterAcl.rules.length >= 2, `Expected at least 2 explicit Allow ACEs, got ${afterAcl.rules.length}`);
    assert.equal(
      afterAcl.rules.filter((r) => r.isInherited).length,
      0,
      `makePrivateTemp directory must contain 0 inherited ACEs: ${JSON.stringify(afterAcl.rules)}`
    );

    const extraPrincipals = afterAcl.rules.filter((r) => !allowedSids.has(r.sid));
    const extraWritePrincipals = afterAcl.rules.filter((r) => r.type === 'Allow' && r.hasWrite && !allowedSids.has(r.sid));
    const widePrincipals = afterAcl.rules.filter((r) => forbiddenWideSids.has(r.sid));
    assert.equal(extraPrincipals.length, 0, `Unexpected ACE principals after makePrivateTemp: ${JSON.stringify(extraPrincipals)}`);
    assert.equal(extraWritePrincipals.length, 0, `Unexpected write-capable principals after makePrivateTemp: ${JSON.stringify(extraWritePrincipals)}`);
    assert.equal(widePrincipals.length, 0, `Forbidden broad principals found after makePrivateTemp: ${JSON.stringify(widePrincipals)}`);

    const currentUserRule = afterAcl.rules.find((r) => r.sid === afterAcl.currentUserSid && r.type === 'Allow');
    const systemRule = afterAcl.rules.find((r) => r.sid === 'S-1-5-18' && r.type === 'Allow');
    assert.ok(currentUserRule && /FullControl/i.test(currentUserRule.rights), 'Current user must have FullControl Allow ACE');
    assert.ok(systemRule && /FullControl/i.test(systemRule.rights), 'SYSTEM (S-1-5-18) must have FullControl Allow ACE');
    assert.match(currentUserRule.inheritanceFlags, /ContainerInherit/, 'Current user ACE must carry ContainerInherit');
    assert.match(currentUserRule.inheritanceFlags, /ObjectInherit/, 'Current user ACE must carry ObjectInherit');

    // 2B. Verify ContainerInherit,ObjectInherit propagates locked-down ACL to nested subfolder & file
    const nestedDir = path.join(privateDir, 'nested');
    const nestedFile = path.join(nestedDir, 'secret-cache.bin');
    await mkdir(nestedDir, { recursive: true });
    await writeFile(nestedFile, 'private-cache-payload', 'utf8');
    const childFileAcl = await inspectAcl(nestedFile);
    const childExtraWrite = childFileAcl.rules.filter((r) => r.type === 'Allow' && r.hasWrite && !allowedSids.has(r.sid));
    const childWide = childFileAcl.rules.filter((r) => forbiddenWideSids.has(r.sid));
    assert.equal(childExtraWrite.length, 0, `Child file inside private temp leaked write ACE: ${JSON.stringify(childExtraWrite)}`);
    assert.equal(childWide.length, 0, `Child file inside private temp leaked wide principal ACE: ${JSON.stringify(childWide)}`);

    // 2C. Adversarial tainted-ACL stripping check: explicitly grant BUILTIN\Users Modify, confirm Get-Acl
    //     detects the rogue write ACE, then run makePrivateTemp and confirm it is completely stripped.
    const taintedDir = path.join(root, 'acl-tainted-dir');
    await mkdir(taintedDir, { recursive: true });
    await execFileAsync(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        "$ErrorActionPreference='Stop'; $acl=Get-Acl -LiteralPath $env:WCU_ACL_TARGET; $users=[Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'); $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($users,'Modify','ContainerInherit,ObjectInherit','None','Allow')); Set-Acl -LiteralPath $env:WCU_ACL_TARGET -AclObject $acl",
      ],
      { env: buildPs51Env(process.env, { WCU_ACL_TARGET: taintedDir }), timeout: 20000 }
    );
    const taintedBefore = await inspectAcl(taintedDir);
    assert.ok(
      taintedBefore.rules.some((r) => r.sid === 'S-1-5-32-545' && r.type === 'Allow' && r.hasWrite),
      'Sanity check failed: Get-Acl must detect injected BUILTIN\\Users Modify ACE before hardening'
    );
    makePrivateTemp(taintedDir);
    const taintedAfter = await inspectAcl(taintedDir);
    assert.equal(taintedAfter.areAccessRulesProtected, true);
    assert.equal(
      taintedAfter.rules.filter((r) => !allowedSids.has(r.sid)).length,
      0,
      `makePrivateTemp failed to strip injected BUILTIN\\Users Modify ACE: ${JSON.stringify(taintedAfter.rules)}`
    );

    summary.suite2_privateTempNtfsAcl = {
      areAccessRulesProtected: afterAcl.areAccessRulesProtected,
      explicitAceSids: afterAcl.rules.map((r) => r.sid),
      extraWritePrincipals: extraWritePrincipals.length,
      childFileExtraWritePrincipals: childExtraWrite.length,
      taintedUsersModifyStripped: true,
    };
  }

  // ==========================================================================
  // SUITE 3: Zero Foreground Console Flash (Static Source Audit + Live Monitor)
  // ==========================================================================

  // 3A. Static source audit across all mcp/*.mjs and scripts/*.ps1
  {
    // First run negative self-tests on both static auditors so a silent regex bug can never false-pass.
    const synthBadMjs = auditMjsSource(
      'synthetic-bad.mjs',
      "import { spawn } from 'node:child_process';\nfunction bad() { return spawn('cmd.exe', ['/c', 'echo hi'], { stdio: 'ignore' }); }\n"
    );
    assert.equal(synthBadMjs.violations.length, 1, 'Static JS auditor must detect missing windowsHide: true');
    const synthBadPs1 = auditPs1Source(
      'synthetic-bad.ps1',
      "$psi = [Diagnostics.ProcessStartInfo]::new()\n$psi.FileName = 'cmd.exe'\n$psi.UseShellExecute = $false\n[Diagnostics.Process]::Start($psi)\n"
    );
    assert.equal(synthBadPs1.violations.length, 1, 'Static PS1 auditor must detect missing CreateNoWindow = $true');

    // Audit every mcp/*.mjs file
    const mjsFiles = readdirSync(mcpDir).filter((f) => f.endsWith('.mjs')).sort();
    const mjsAudited = [];
    const mjsExempted = [];
    const mjsViolations = [];
    for (const file of mjsFiles) {
      const src = readFileSync(path.join(mcpDir, file), 'utf8');
      const res = auditMjsSource(file, src);
      mjsAudited.push(...res.audited);
      mjsExempted.push(...res.exempted);
      mjsViolations.push(...res.violations);
    }
    assert.ok(mjsAudited.length >= 25, `Expected >=25 audited background child_process calls in mcp/*.mjs, got ${mjsAudited.length}`);
    assert.deepEqual(
      mjsViolations,
      [],
      `Found background child_process calls in mcp/*.mjs missing windowsHide: true:\n${JSON.stringify(mjsViolations, null, 2)}`
    );
    assert.ok(
      mjsExempted.some((e) => e.file === 'mcp/browser-extension-install.mjs' && e.ownerFn === 'openBrowserStore'),
      'openBrowserStore must remain explicitly recognized as intentional browser store launcher'
    );

    // Audit every scripts/*.ps1 file
    const ps1Files = readdirSync(scriptsDir).filter((f) => f.endsWith('.ps1')).sort();
    const ps1Audited = [];
    const ps1Exempted = [];
    const ps1Violations = [];
    for (const file of ps1Files) {
      const src = readFileSync(path.join(scriptsDir, file), 'utf8');
      const res = auditPs1Source(file, src);
      ps1Audited.push(...res.audited);
      ps1Exempted.push(...res.exempted);
      ps1Violations.push(...res.violations);
    }
    assert.ok(ps1Audited.length >= 7, `Expected >=7 audited background process launches in scripts/*.ps1, got ${ps1Audited.length}`);
    assert.deepEqual(
      ps1Violations,
      [],
      `Found background process launches in scripts/*.ps1 missing CreateNoWindow/CREATE_NO_WINDOW/-WindowStyle Hidden:\n${JSON.stringify(ps1Violations, null, 2)}`
    );

    // Explicitly verify buildNativeHostProbeCommand hidden ProcessStartInfo contract
    const probeCmd = buildNativeHostProbeCommand();
    assert.match(probeCmd, /\$start\.UseShellExecute\s*=\s*\$false/);
    assert.match(probeCmd, /\$start\.CreateNoWindow\s*=\s*\$true/);
    assert.match(probeCmd, /\$start\.WindowStyle\s*=\s*\[Diagnostics\.ProcessWindowStyle\]::Hidden/);

    summary.suite3_zeroFlashStaticAndDynamic.staticAudit = {
      mjsFilesScanned: mjsFiles.length,
      mjsBackgroundCallsVerified: mjsAudited.length,
      mjsIntentionalGuiExemptions: mjsExempted.map((e) => `${e.file}:${e.line}(${e.ownerFn})`),
      mjsViolations: mjsViolations.length,
      ps1FilesScanned: ps1Files.length,
      ps1BackgroundLaunchesVerified: ps1Audited.length,
      ps1IntentionalGuiExemptions: ps1Exempted.map((e) => `${e.file}:${e.line}`),
      ps1Violations: ps1Violations.length,
      auditorNegativeSelfTestPassed: true,
    };
  }

  // 3B. Live dynamic ConsoleWindowClass / PseudoConsoleWindow / CASCADIA flash monitor
  //     running concurrently while invoking probeNativeHost and `mcp/server.mjs --self-test`
  {
    const dynDir = path.join(root, 'dynamic-noflash');
    await mkdir(path.join(dynDir, 'control'), { recursive: true });
    makePrivateTemp(dynDir);

    // Prepare probeNativeHost fixtures BEFORE starting the monitor so compilation is cleanly separated,
    // while probeNativeHost itself (valid stub, bad PE, missing exe) + server --self-test run under live monitoring.
    const stubCs = path.join(dynDir, 'probe-stub.cs');
    const stubExe = path.join(dynDir, 'probe-stub.exe');
    await writeFile(
      stubCs,
      'class ProbeStub { static int Main(string[] args) { return args.Length > 0 && args[0] == "--probe" ? 0 : 1; } }\n',
      'utf8'
    );
    await compileWithCsc(stubCs, stubExe);

    const badPeExe = path.join(dynDir, 'not-a-pe.exe');
    await writeFile(badPeExe, 'not-a-valid-pe-executable-fixture', 'utf8');
    const missingExe = path.join(dynDir, 'definitely-missing-host.exe');

    // Compile lightweight zero-console /target:winexe ConsoleWindowClass flash monitor.
    const monitorCs = path.join(dynDir, 'console-flash-monitor.cs');
    const monitorExe = path.join(dynDir, 'console-flash-monitor.exe');
    const readyFile = path.join(dynDir, 'monitor-ready.json');
    const stopFile = path.join(dynDir, 'monitor-stop.flag');
    const reportFile = path.join(dynDir, 'monitor-report.json');

    const monitorSource = `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public static class ConsoleFlashMonitor {
  const uint EVENT_OBJECT_CREATE = 0x8000;
  const uint EVENT_OBJECT_SHOW = 0x8002;
  const uint EVENT_SYSTEM_FOREGROUND = 0x0003;
  const uint WINEVENT_OUTOFCONTEXT = 0x0000;
  const uint TH32CS_SNAPPROCESS = 0x00000002;
  const int DWMWA_CLOAKED = 14;

  delegate void WinEventDelegate(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);
  delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  struct RECT { public int left, top, right, bottom; }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct PROCESSENTRY32 {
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

  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hmodWinEventProc, WinEventDelegate lpfnWinEventProc, uint idProcess, uint idThread, uint dwFlags);
  [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hWinEventHook);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder buf, int maxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder buf, int maxCount);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint th32ProcessID);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32First(IntPtr snap, ref PROCESSENTRY32 pe);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32Next(IntPtr snap, ref PROCESSENTRY32 pe);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  static readonly HashSet<string> ConsoleClasses = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "ConsoleWindowClass",
    "PseudoConsoleWindow",
    "CASCADIA_HOSTING_WINDOW_CLASS"
  };

  static uint rootPid;
  static HashSet<long> baselineHwnds = new HashSet<long>();
  static HashSet<long> recordedHwnds = new HashSet<long>();
  static List<Dictionary<string, object>> flashViolations = new List<Dictionary<string, object>>();
  static List<Dictionary<string, object>> unrelatedExternalConsoles = new List<Dictionary<string, object>>();
  static int pollSamples = 0;
  static int hookEvents = 0;

  static Dictionary<uint, uint> SnapshotParents(out Dictionary<uint, string> exeNames) {
    var parents = new Dictionary<uint, uint>();
    exeNames = new Dictionary<uint, string>();
    IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return parents;
    try {
      var pe = new PROCESSENTRY32 { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32)) };
      if (Process32First(snap, ref pe)) {
        do {
          parents[pe.th32ProcessID] = pe.th32ParentProcessID;
          exeNames[pe.th32ProcessID] = pe.szExeFile ?? "";
        } while (Process32Next(snap, ref pe));
      }
    } finally {
      CloseHandle(snap);
    }
    return parents;
  }

  static bool IsConsoleClass(IntPtr hwnd, out string className) {
    var sb = new StringBuilder(128);
    int n = GetClassName(hwnd, sb, sb.Capacity);
    className = n > 0 ? sb.ToString() : "";
    return n > 0 && ConsoleClasses.Contains(className);
  }

  static bool IsVisibleForegroundConsole(IntPtr hwnd, out RECT rect) {
    rect = new RECT();
    if (!IsWindow(hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd)) return false;
    int cloaked = 0;
    if (DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, out cloaked, sizeof(int)) == 0 && cloaked != 0) return false;
    if (!GetWindowRect(hwnd, out rect)) return false;
    return (rect.right - rect.left) > 0 && (rect.bottom - rect.top) > 0;
  }

  static void InspectWindow(IntPtr hwnd, string source) {
    long h = hwnd.ToInt64();
    if (h == 0 || baselineHwnds.Contains(h) || recordedHwnds.Contains(h)) return;
    string className;
    if (!IsConsoleClass(hwnd, out className)) return;
    RECT rect;
    if (!IsVisibleForegroundConsole(hwnd, out rect)) return;

    recordedHwnds.Add(h);
    uint pid = 0;
    GetWindowThreadProcessId(hwnd, out pid);
    var titleBuf = new StringBuilder(256);
    GetWindowText(hwnd, titleBuf, titleBuf.Capacity);

    Dictionary<uint, string> exeNames;
    var parents = SnapshotParents(out exeNames);
    var chain = new List<uint>();
    bool inTestTree = false;
    bool processAlive = pid != 0 && parents.ContainsKey(pid);
    uint cur = pid;
    int guard = 0;
    while (cur != 0 && guard++ < 32) {
      chain.Add(cur);
      if (cur == rootPid) { inTestTree = true; break; }
      uint parent;
      if (!parents.TryGetValue(cur, out parent) || parent == cur) break;
      cur = parent;
    }

    string exe = (pid != 0 && exeNames.ContainsKey(pid)) ? exeNames[pid] : "";
    var entry = new Dictionary<string, object> {
      { "hwnd", h },
      { "pid", (long)pid },
      { "exe", exe },
      { "className", className },
      { "title", titleBuf.ToString() },
      { "source", source },
      { "inTestTree", inTestTree },
      { "processAlive", processAlive },
      { "ancestors", chain.ConvertAll(x => (long)x).ToArray() },
      { "rect", new Dictionary<string, int> { { "left", rect.left }, { "top", rect.top }, { "right", rect.right }, { "bottom", rect.bottom } } },
      { "ts", DateTime.UtcNow.ToString("o") }
    };

    // Count as violation if owned by our test process tree OR if transient/short-lived process already exited
    // before parent-chain resolution (never miss a brief console flash).
    if (inTestTree || !processAlive) {
      flashViolations.Add(entry);
    } else {
      unrelatedExternalConsoles.Add(entry);
    }
  }

  static void PollAll(string source) {
    pollSamples++;
    EnumWindows(delegate(IntPtr hwnd, IntPtr lp) {
      InspectWindow(hwnd, source);
      return true;
    }, IntPtr.Zero);
  }

  [STAThread]
  public static int Main(string[] args) {
    if (args.Length < 4) return 2;
    rootPid = uint.Parse(args[0]);
    string readyPath = args[1];
    string stopPath = args[2];
    string reportPath = args[3];

    // Record every pre-existing console window before monitoring starts.
    EnumWindows(delegate(IntPtr hwnd, IntPtr lp) {
      string cls;
      if (IsConsoleClass(hwnd, out cls)) baselineHwnds.Add(hwnd.ToInt64());
      return true;
    }, IntPtr.Zero);

    WinEventDelegate hookProc = delegate(IntPtr hh, uint ev, IntPtr hwnd, int idObj, int idChild, uint tid, uint time) {
      if (idObj != 0) return;
      hookEvents++;
      InspectWindow(hwnd, "WinEvent:0x" + ev.ToString("X"));
    };

    IntPtr hCreate = SetWinEventHook(EVENT_OBJECT_CREATE, EVENT_OBJECT_CREATE, IntPtr.Zero, hookProc, 0, 0, WINEVENT_OUTOFCONTEXT);
    IntPtr hShow = SetWinEventHook(EVENT_OBJECT_SHOW, EVENT_OBJECT_SHOW, IntPtr.Zero, hookProc, 0, 0, WINEVENT_OUTOFCONTEXT);
    IntPtr hFg = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, hookProc, 0, 0, WINEVENT_OUTOFCONTEXT);

    var json = new JavaScriptSerializer();
    var timer = new System.Windows.Forms.Timer { Interval = 15 };
    timer.Tick += delegate {
      PollAll("EnumWindows");
      if (File.Exists(stopPath)) {
        timer.Stop();
        Application.ExitThread();
      }
    };

    File.WriteAllText(readyPath, json.Serialize(new Dictionary<string, object> {
      { "ready", true },
      { "monitorPid", Process.GetCurrentProcess().Id },
      { "baselineConsoleCount", baselineHwnds.Count },
      { "hooksInstalled", hCreate != IntPtr.Zero && hShow != IntPtr.Zero && hFg != IntPtr.Zero }
    }), new UTF8Encoding(false));

    timer.Start();
    Application.Run();

    if (hCreate != IntPtr.Zero) UnhookWinEvent(hCreate);
    if (hShow != IntPtr.Zero) UnhookWinEvent(hShow);
    if (hFg != IntPtr.Zero) UnhookWinEvent(hFg);
    GC.KeepAlive(hookProc);

    // Final sweep before writing report.
    PollAll("FinalSweep");
    File.WriteAllText(reportPath, json.Serialize(new Dictionary<string, object> {
      { "samples", pollSamples },
      { "hookEvents", hookEvents },
      { "baselineConsoleCount", baselineHwnds.Count },
      { "flashViolations", flashViolations.ToArray() },
      { "unrelatedExternalConsoles", unrelatedExternalConsoles.ToArray() }
    }), new UTF8Encoding(false));
    return 0;
  }
}
`;
    await writeFile(monitorCs, monitorSource, 'utf8');
    compileCSharp(cscExe, monitorCs, monitorExe, {
      target: 'winexe',
      references: ['System.Windows.Forms.dll', 'System.Web.Extensions.dll', 'System.Core.dll'],
      warnAsError: true,
    });

    const monitorProc = spawn(monitorExe, [String(process.pid), readyFile, stopFile, reportFile], {
      windowsHide: true,
      stdio: 'ignore',
    });

    try {
      let readyPayload = null;
      for (let i = 0; i < 100 && !readyPayload; i++) {
        assert.equal(monitorProc.exitCode, null, `Console flash monitor exited prematurely (code=${monitorProc.exitCode})`);
        if (existsSync(readyFile)) {
          try {
            readyPayload = JSON.parse(await readFile(readyFile, 'utf8'));
          } catch {}
        }
        if (!readyPayload) await delay(30);
      }
      assert.ok(readyPayload?.ready, 'Console flash monitor failed to become ready');
      assert.equal(readyPayload.hooksInstalled, true, 'Win32 SetWinEventHook must install cleanly');

      // Exercise probeNativeHost (all 3 branches) + `mcp/server.mjs --self-test` simultaneously & sequentially
      const selfTestEnv = buildPs51Env(process.env, {
        TEMP: dynDir,
        TMP: dynDir,
        WCU_CONTROL_DIR: path.join(dynDir, 'control'),
        WCU_INDICATOR: '0',
        WCU_TEST_NO_TAKEOVER: '1',
        WCU_BROWSER_LANE: 'off',
      });

      const [probeValid, probeBadPe, probeMissing, selfTestRes] = await Promise.all([
        probeNativeHost(stubExe),
        probeNativeHost(badPeExe),
        probeNativeHost(missingExe),
        execFileAsync(process.execPath, [serverScriptPath, '--self-test'], {
          env: selfTestEnv,
          timeout: 60000,
          maxBuffer: 8 * 1024 * 1024,
        }),
      ]);

      assert.equal(probeValid, null, `probeNativeHost(validStub) must return null, got ${probeValid}`);
      assert.equal(probeBadPe, 'launch-failed', `probeNativeHost(badPe) must return 'launch-failed', got ${probeBadPe}`);
      assert.equal(probeMissing, 'launch-failed', `probeNativeHost(missingExe) must return 'launch-failed', got ${probeMissing}`);

      const selfTestJson = JSON.parse(selfTestRes.stdout.trim());
      assert.equal(selfTestJson.ok, true, `mcp/server.mjs --self-test returned ok!=true: ${selfTestRes.stdout}`);
      assert.equal(selfTestJson.backend?.ok, true, 'self-test backend must report ok=true');
      assert.equal(selfTestJson.screenshot?.ok, true, 'self-test screenshot must report ok=true');
      if (selfTestJson.backend?.activeWindow?.boundingBox) {
        const bb = selfTestJson.backend.activeWindow.boundingBox;
        assert.ok(Number.isInteger(bb.centerX) && Number.isInteger(bb.centerY), 'self-test activeWindow centers must be integer');
      }

      // Allow a short trailing window so any delayed console teardown is observed.
      await delay(120);
      await writeFile(stopFile, 'stop', 'utf8');
      for (let i = 0; i < 100 && monitorProc.exitCode === null; i++) await delay(30);
      assert.equal(monitorProc.exitCode, 0, `Console flash monitor exit code expected 0, got ${monitorProc.exitCode}`);

      const monitorReport = JSON.parse(await readFile(reportFile, 'utf8'));
      assert.ok(monitorReport.samples >= 5, `Monitor must actively sample during execution, got samples=${monitorReport.samples}`);
      assert.equal(
        monitorReport.flashViolations.length,
        0,
        `Detected foreground console flash violation(s): ${JSON.stringify(monitorReport.flashViolations, null, 2)}`
      );

      summary.suite3_zeroFlashStaticAndDynamic.dynamicProbe = {
        hooksInstalled: readyPayload.hooksInstalled,
        samples: monitorReport.samples,
        hookEvents: monitorReport.hookEvents,
        baselineConsoleCount: monitorReport.baselineConsoleCount,
        probeValidResult: probeValid,
        probeBadPeResult: probeBadPe,
        probeMissingResult: probeMissing,
        selfTestOk: selfTestJson.ok,
        selfTestScreenshotBytes: selfTestJson.screenshot?.bytes ?? 0,
        flashViolations: monitorReport.flashViolations.length,
        unrelatedExternalConsoles: monitorReport.unrelatedExternalConsoles.length,
      };
    } finally {
      await writeFile(stopFile, 'stop', 'utf8').catch(() => {});
      for (let i = 0; i < 40 && monitorProc.exitCode === null; i++) await delay(50);
      if (monitorProc.exitCode === null) monitorProc.kill();
    }
  }

  summary.passed = true;
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
