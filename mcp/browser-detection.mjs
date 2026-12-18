import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

function candidateExecutableDirs(executable) {
  const dir = path.dirname(executable);
  const dirs = [dir];
  try {
    const realDir = path.dirname(realpathSync(executable));
    if (realDir && realDir !== dir) dirs.push(realDir);
  } catch { }
  return dirs;
}

// Firefox derivatives use the same application ID even when renamed.
export function isGeckoExecutable(executable) {
  if (!executable) return false;
  for (const dir of candidateExecutableDirs(executable)) {
    for (const relative of ['application.ini', 'browser/application.ini']) {
      try {
        const ini = readFileSync(path.join(dir, relative), 'utf8');
        const app = /(?:^|\r?\n)\[App\]\s*\r?\n([\s\S]*?)(?=\r?\n\[|$)/i.exec(ini)?.[1] ?? '';
        if (/^ID=\{ec8030f7-c20a-464f-9b0e-13a3a9e97384\}\s*$/mi.test(app)) return true;
      } catch { }
    }
  }
  return false;
}

// A Chromium-family browser keeps its engine in a DLL beside the program or in
// a version folder (Chrome: 131.0.6778.86\chrome.dll). Electron apps carry no
// such DLL, so they are not mistaken for a browser and never started here.
const CHROMIUM_DLLS = ['chrome.dll', 'msedge.dll', 'vivaldi.dll', 'opera_browser.dll'];
export function chromiumApplication(executable) {
  if (!executable) return null;
  const name = path.basename(executable, path.extname(executable));
  for (const dir of candidateExecutableDirs(executable)) {
    let names;
    try { names = readdirSync(dir); } catch { continue; }
    if (names.some(entry => CHROMIUM_DLLS.includes(entry.toLowerCase()))) return { engine: 'chromium', name, version: null };
    for (const entry of names) {
      if (!/^\d+(?:\.\d+){3}$/.test(entry)) continue;
      try { if (readdirSync(path.join(dir, entry)).some(file => CHROMIUM_DLLS.includes(file.toLowerCase()))) return { engine: 'chromium', name, version: entry }; } catch { }
    }
  }
  return null;
}

// Chrome++ (Bush2021/chrome_plus) injects a sibling version.dll (or setdll'd
// chrome++.dll / version-<arch>.dll) that exports portable() and re-spawns
// chrome.exe with bInheritHandles=FALSE + ExitProcess(0) unless --portable is
// already present. Inspect PE export tables read-only so third-party DLLs are
// never executed.
const CHROME_PLUS_DLLS = ['version.dll', 'chrome++.dll', 'version-x64.dll', 'version-x86.dll', 'version-arm64.dll'];
const CHROME_PLUS_EXPORT_RE = /^(?:\?portable@@|portable$)/i;
const CHROME_PLUS_SANDBOX_FEATURE = 'WinSboxNoFakeGdiInit';
const MAX_PE_BYTES = 4 * 1024 * 1024;
const MAX_PE_EXPORTS = 512;
const MAX_INI_BYTES = 1024 * 1024;
const peExportCache = new Map();

export function readPeExportNames(filePath) {
  if (typeof filePath !== 'string' || !filePath) return [];
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return [];
  }
  if (!st.isFile() || st.size < 0x40 || st.size > MAX_PE_BYTES) return [];
  const cacheKey = filePath.toLowerCase();
  const cached = peExportCache.get(cacheKey);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return [...cached.names];
  }
  let fd = null;
  const names = [];
  try {
    fd = openSync(filePath, 'r');
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile() || fdStat.size < 0x40 || fdStat.size > MAX_PE_BYTES) return [];
    const buf = Buffer.allocUnsafe(fdStat.size);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, total);
      if (n <= 0) break;
      total += n;
    }
    const view = total === buf.length ? buf : buf.subarray(0, total);
    if (view.length < 0x40 || view[0] !== 0x4d || view[1] !== 0x5a) return [];
    const peOffset = view.readUInt32LE(0x3c);
    if (peOffset < 0x40 || peOffset + 24 > view.length) return [];
    if (view[peOffset] !== 0x50 || view[peOffset + 1] !== 0x45 || view[peOffset + 2] !== 0 || view[peOffset + 3] !== 0) return [];
    const numberOfSections = view.readUInt16LE(peOffset + 6);
    const sizeOfOptionalHeader = view.readUInt16LE(peOffset + 20);
    if (numberOfSections === 0 || numberOfSections > 128 || sizeOfOptionalHeader < 2) return [];
    const optOffset = peOffset + 24;
    if (optOffset + sizeOfOptionalHeader > view.length) return [];
    const magic = view.readUInt16LE(optOffset);
    let rvaCountOff, exportDirOff;
    if (magic === 0x10b) {
      if (sizeOfOptionalHeader < 104) return [];
      rvaCountOff = optOffset + 92;
      exportDirOff = optOffset + 96;
    } else if (magic === 0x20b) {
      if (sizeOfOptionalHeader < 120) return [];
      rvaCountOff = optOffset + 108;
      exportDirOff = optOffset + 112;
    } else {
      return [];
    }
    if (view.readUInt32LE(rvaCountOff) < 1) return [];
    const exportRva = view.readUInt32LE(exportDirOff);
    if (exportRva === 0) return [];
    const secTableOffset = optOffset + sizeOfOptionalHeader;
    if (secTableOffset + numberOfSections * 40 > view.length) return [];
    const sections = [];
    for (let i = 0; i < numberOfSections; i++) {
      const off = secTableOffset + i * 40;
      sections.push({
        virtualSize: view.readUInt32LE(off + 8),
        virtualAddress: view.readUInt32LE(off + 12),
        sizeOfRawData: view.readUInt32LE(off + 16),
        pointerToRawData: view.readUInt32LE(off + 20),
      });
    }
    const rvaToOffset = (rva, bytes = 1) => {
      for (const s of sections) {
        const span = Math.max(s.virtualSize, s.sizeOfRawData);
        if (rva >= s.virtualAddress && rva < s.virtualAddress + span) {
          const delta = rva - s.virtualAddress;
          if (delta + bytes > s.sizeOfRawData) return -1;
          const fileOff = s.pointerToRawData + delta;
          return fileOff >= 0 && fileOff + bytes <= view.length ? fileOff : -1;
        }
      }
      return -1;
    };
    const exportOff = rvaToOffset(exportRva, 40);
    if (exportOff < 0) return [];
    const numberOfNames = Math.min(view.readUInt32LE(exportOff + 24), MAX_PE_EXPORTS);
    const namesRva = view.readUInt32LE(exportOff + 32);
    if (numberOfNames === 0 || namesRva === 0) return [];
    const namesOff = rvaToOffset(namesRva, numberOfNames * 4);
    if (namesOff < 0) return [];
    for (let i = 0; i < numberOfNames; i++) {
      const nameRva = view.readUInt32LE(namesOff + i * 4);
      const nameOff = rvaToOffset(nameRva);
      if (nameOff < 0) continue;
      const limit = Math.min(view.length, nameOff + 256);
      let end = nameOff;
      while (end < limit && view[end] !== 0) end++;
      if (end > nameOff && end < limit && rvaToOffset(nameRva, end - nameOff + 1) === nameOff) {
        names.push(view.toString('latin1', nameOff, end));
      }
    }
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { }
    }
  }
  peExportCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, names });
  if (peExportCache.size > 32) peExportCache.delete(peExportCache.keys().next().value);
  return [...names];
}

export function detectChromePlus(executable) {
  const none = { detected: false, dllPath: null, iniPath: null, reason: null };
  if (typeof executable !== 'string') return none;
  const trimmed = executable.trim();
  if (!trimmed) return none;
  for (const dir of candidateExecutableDirs(trimmed)) {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    const byLower = new Map();
    for (const entry of entries) byLower.set(entry.toLowerCase(), entry);
    const iniName = byLower.get('chrome++.ini');
    let iniPath = null;
    if (iniName) {
      const candidateIni = path.join(dir, iniName);
      try { if (statSync(candidateIni).isFile()) iniPath = candidateIni; } catch { }
    }
    let firstDll = null;
    for (const dll of CHROME_PLUS_DLLS) {
      const actual = byLower.get(dll);
      if (!actual) continue;
      const candidateDll = path.join(dir, actual);
      try { if (!statSync(candidateDll).isFile()) continue; } catch { continue; }
      if (!firstDll) firstDll = candidateDll;
      const exports = readPeExportNames(candidateDll);
      if (exports.some(name => CHROME_PLUS_EXPORT_RE.test(name))) {
        return { detected: true, dllPath: candidateDll, iniPath, reason: 'pe-export' };
      }
    }
    if (firstDll && iniPath) {
      return { detected: true, dllPath: firstDll, iniPath, reason: 'ini+dll' };
    }
  }
  return none;
}

function decodeIniBuffer(buf) {
  if (!buf || buf.length === 0) return '';
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = buf.subarray(2);
    const even = body.length - (body.length % 2);
    const swapped = Buffer.allocUnsafe(even);
    for (let i = 0; i < even; i += 2) {
      swapped[i] = body[i + 1];
      swapped[i + 1] = body[i];
    }
    return swapped.toString('utf16le');
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch { }
  try {
    return new TextDecoder('gb18030').decode(buf);
  } catch { }
  return buf.toString('utf8');
}

function stripIniQuotes(value) {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function expandChromePlusPath(raw, appDir, env = process.env) {
  const envMap = new Map();
  if (env && typeof env === 'object') {
    for (const [key, val] of Object.entries(env)) {
      if (typeof val === 'string') envMap.set(key.toLowerCase(), val);
    }
  }
  return raw.replace(/%([^%]+)%/g, (match, name) => {
    const lower = name.toLowerCase();
    if (lower === 'app') return appDir;
    return envMap.has(lower) ? envMap.get(lower) : match;
  });
}

export function parseChromePlusDataDir(iniText, appDir, env = process.env) {
  const isWinPath = /^[a-z]:[\\/]/i.test(appDir) || /^\\\\/.test(appDir);
  const resolveDir = (...parts) => (isWinPath ? path.win32.resolve(...parts) : path.resolve(...parts));
  const fallback = resolveDir(appDir, '..', 'Data');
  if (typeof iniText !== 'string' || !iniText) return fallback;
  let inGeneral = false;
  let foundValue = null;
  for (const rawLine of iniText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';')) continue;
    if (line.startsWith('[')) {
      const close = line.indexOf(']');
      if (close > 1) {
        inGeneral = line.slice(1, close).trim().toLowerCase() === 'general';
        continue;
      }
    }
    if (!inGeneral) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    if (key !== 'data_dir') continue;
    foundValue = stripIniQuotes(line.slice(eq + 1).trim());
    break;
  }
  if (foundValue === null || foundValue === '') return fallback;
  if (foundValue.toLowerCase() === 'none') return null;
  const expanded = expandChromePlusPath(foundValue, appDir, env).trim();
  if (!expanded) return fallback;
  return resolveDir(appDir, expanded);
}

export function chromePlusUserDataDir(executable, env = process.env) {
  const info = detectChromePlus(executable);
  if (!info.detected) return null;
  const appDir = info.dllPath ? path.dirname(info.dllPath) : path.dirname(executable.trim());
  if (!info.iniPath) return parseChromePlusDataDir('', appDir, env);
  try {
    const st = statSync(info.iniPath);
    if (!st.isFile() || st.size > MAX_INI_BYTES) return parseChromePlusDataDir('', appDir, env);
    const text = decodeIniBuffer(readFileSync(info.iniPath));
    return parseChromePlusDataDir(text, appDir, env);
  } catch {
    return parseChromePlusDataDir('', appDir, env);
  }
}

// Keep Chrome++ from respawning without inherited stdio/CDP pipe handles,
// preserve Win32k sandbox compatibility for version.dll, and keep disk cache
// inside DSH's own profile folder instead of Chrome++'s personal ..\Cache.
export function chromePlusLaunchArgs(executable, args = [], { cacheDir } = {}) {
  const list = Array.isArray(args) ? [...args] : [];
  if (!detectChromePlus(executable).detected) return list;
  const splitIdx = list.findIndex(arg => arg === '--' || (typeof arg === 'string' && !arg.startsWith('-')));
  const switches = splitIdx === -1 ? list : list.slice(0, splitIdx);
  const trailing = splitIdx === -1 ? [] : list.slice(splitIdx);
  const kept = [];
  const features = [];
  const seenFeatures = new Set();
  const addFeature = (token) => {
    const trimmed = token.trim();
    if (!trimmed || seenFeatures.has(trimmed)) return;
    seenFeatures.add(trimmed);
    features.push(trimmed);
  };
  let hasPortable = false;
  let hasDiskCacheDir = false;
  for (const arg of switches) {
    if (typeof arg !== 'string') {
      kept.push(arg);
      continue;
    }
    if (arg === '--portable' || arg.startsWith('--portable=')) {
      hasPortable = true;
      kept.push(arg);
      continue;
    }
    if (arg.startsWith('--disable-features=')) {
      for (const item of arg.slice('--disable-features='.length).split(',')) addFeature(item);
      continue;
    }
    if (arg.startsWith('--disk-cache-dir=')) {
      hasDiskCacheDir = true;
      kept.push(arg);
      continue;
    }
    kept.push(arg);
  }
  addFeature(CHROME_PLUS_SANDBOX_FEATURE);
  if (!hasPortable) kept.push('--portable');
  if (typeof cacheDir === 'string' && cacheDir.trim() && !hasDiskCacheDir) {
    kept.push(`--disk-cache-dir=${cacheDir.trim()}`);
  }
  kept.push(`--disable-features=${features.join(',')}`);
  return [...kept, ...trailing];
}
