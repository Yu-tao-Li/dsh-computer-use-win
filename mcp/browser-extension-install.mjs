// Sets up the DSH browser extension's side of this computer for the current
// Windows user, with no step for the user: a copy of the extension in a fixed
// folder (the folder an unpacked install points at, refreshed on update), the
// native-messaging host with its manifest and pipe secret, and the HKCU
// registrations that let the installed Chrome, Edge, Brave and Chromium start
// that host for our extension ids only. Nothing here touches a browser profile.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromiumApplication, chromePlusUserDataDir, isGeckoExecutable } from './browser-detection.mjs';
import { defaultExtensionPipeName, sharedExtensionDataPath, sharedExtensionDataRoot } from './data-paths.mjs';
import { makeRedactor } from './redact-core.mjs';
import { classifyStorageSecurityError } from './acl-hint.mjs';
import { IN_WSL } from './takeover.mjs';

export const HOST_NAME = 'com.dsh.computer_use';
// The unpacked development id (manifest key). Store listings add their ids.
export const EXTENSION_IDS = ['pjibdllmlcihclpkkdagglpoghdnhdoi'];
// AMO signed / temporary WebExtension ID for Firefox 0.2.0+.
export const FIREFOX_EXTENSION_ID = 'computer-use-win@computeruse.win';
export const FIREFOX_AMO_URLS = Object.freeze({
  'zh-CN': 'https://addons.mozilla.org/zh-CN/firefox/addon/computer-use-win/',
  en: 'https://addons.mozilla.org/en-US/firefox/addon/computer-use-win/',
});
// A draft ID enables native messaging. Set listed only once the public page is live.
export const EXTENSION_STORES = Object.freeze({
  chrome: { id: 'gkkafiaamdmjfffnegnineckhabkbmgp', listed: true },
  edge: { id: 'jjoeekfcdjepbhjbkfaepdjoaihdnkga', listed: true },
  firefox: { id: FIREFOX_EXTENSION_ID, listed: true, url: FIREFOX_AMO_URLS.en, urls: FIREFOX_AMO_URLS },
});
const STORE_LOCALES = new Set(['zh-CN', 'en']);
const AMO_LOCALES = Object.freeze({ 'zh-CN': 'zh-CN', en: 'en-US' });
const CHROMIUM_STORE_BROWSERS = new Set(['chrome', 'edge', 'brave', 'chromium']);
const validAmoUrl = url => {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'addons.mozilla.org';
  } catch {
    return false;
  }
};
export function withStoreLocale(url, hl) {
  if (!url || !STORE_LOCALES.has(hl)) return url;
  const parsed = new URL(url);
  if (parsed.protocol === 'https:' && parsed.hostname === 'addons.mozilla.org') {
    const amoLocale = AMO_LOCALES[hl];
    if (!amoLocale) return url;
    parsed.searchParams.delete('hl');
    if (/^\/[a-z]{2}(?:-[A-Za-z]{2,4})?\/firefox\//.test(parsed.pathname)) {
      parsed.pathname = parsed.pathname.replace(/^\/[a-z]{2}(?:-[A-Za-z]{2,4})?\//, `/${amoLocale}/`);
    } else if (parsed.pathname.startsWith('/firefox/')) {
      parsed.pathname = `/${amoLocale}${parsed.pathname}`;
    }
    return parsed.toString();
  }
  parsed.searchParams.set('hl', hl);
  return parsed.toString();
}
const validStoreId = id => typeof id === 'string' && /^[a-p]{32}$/.test(id);
export function storeFor(browser, stores = EXTENSION_STORES, hl) {
  if (typeof browser !== 'string' || !stores || typeof stores !== 'object') return null;
  if (browser === 'firefox') {
    const fx = stores.firefox;
    if (fx?.listed !== true) return null;
    const localized = STORE_LOCALES.has(hl) && fx.urls && validAmoUrl(fx.urls[hl]) ? fx.urls[hl] : null;
    if (localized) return { name: 'firefox', url: localized };
    if (validAmoUrl(fx.url)) {
      return { name: 'firefox', url: withStoreLocale(fx.url, hl) };
    }
    return null;
  }
  if (!CHROMIUM_STORE_BROWSERS.has(browser)) return null;
  const visible = name => stores[name]?.listed === true && validStoreId(stores[name].id);
  if (browser === 'edge' && visible('edge')) {
    return { name: 'edge', url: withStoreLocale('https://microsoftedge.microsoft.com/addons/detail/' + stores.edge.id, hl) };
  }
  if (!visible('chrome')) return null;
  return { name: 'chrome', url: withStoreLocale('https://chromewebstore.google.com/detail/' + stores.chrome.id, hl) };
}
export const extensionIds = (stores = EXTENSION_STORES) =>
  [...new Set([...EXTENSION_IDS, ...Object.values(stores ?? {}).map(store => store?.id).filter(validStoreId)])];
export const REGISTRY_ROOTS = {
  chrome: 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts',
  edge: 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts',
  // Brave does not override NativeMessagingHosts on Windows; it reads
  // Chromium's Chrome/Chromium keys instead of BraveSoftware (Issue #197).
  brave: 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts',
  chromium: 'HKCU\\Software\\Chromium\\NativeMessagingHosts',
  firefox: 'HKCU\\Software\\Mozilla\\NativeMessagingHosts',
};
// Where each browser's installer puts it, under Program Files, Program Files
// (x86) or (per-user installs) LOCALAPPDATA.
const BROWSER_EXES = {
  chrome: 'Google/Chrome/Application/chrome.exe',
  edge: 'Microsoft/Edge/Application/msedge.exe',
  brave: 'BraveSoftware/Brave-Browser/Application/brave.exe',
  chromium: 'Chromium/Application/chrome.exe',
  firefox: 'Mozilla Firefox/firefox.exe',
};

const FIREFOX_SHARED_FILES = Object.freeze([
  'access-policy.js',
  'browser-tools.js',
  'diagnostics-buffer.js',
  'download-tracker.js',
  'library-requests.js',
  'popup.css',
  'session-store.js',
  'icons/icon-16.png',
  'icons/icon-32.png',
  'icons/icon-48.png',
  'icons/icon-128.png',
]);

const defaultLocalAppData = () => process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const defaultAppData = () => process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const DEFAULT_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function extensionPaths(localAppData, env = process.env) {
  const base = localAppData ? path.join(localAppData, 'dsh-computer-use-win') : sharedExtensionDataRoot(env);
  const installRoot = localAppData ? base : sharedExtensionDataPath(env);
  const installFolder = path.join(installRoot, 'browser-extension');
  const firefoxInstallFolder = path.join(installRoot, 'browser-extension-firefox');
  const host = path.join(base, 'browser-host');
  // seen.json: which browsers the extension has connected from, kept by the
  // server, so the settings page knows it is installed while the browser is closed.
  return {
    base,
    installFolder,
    firefoxInstallFolder,
    extension: path.join(base, 'browser-extension'),
    firefoxExtension: path.join(base, 'browser-extension-firefox'),
    host,
    secretFile: path.join(host, 'secret'),
    config: path.join(host, 'host-config.json'),
    seenFile: path.join(host, 'seen.json'),
  };
}

// One pipe per Windows user, so two users' DSH never meet.
export function extensionPipe(user = `${process.env.USERDOMAIN ?? ''}\\${os.userInfo().username}`) {
  return defaultExtensionPipeName(user);
}

function browserExecutables(browser, env) {
  if (!Object.hasOwn(BROWSER_EXES, browser)) return [];
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean);
  return roots.map(root => path.join(root, BROWSER_EXES[browser])).filter(file => existsSync(file));
}

function browserExecutable(browser, env) {
  return browserExecutables(browser, env)[0];
}

const INSTALLED_BROWSERS_TTL_MS = 30000;
const REGISTERED_FIREFOX_TTL_MS = 30000;
const REGISTERED_FIREFOX_MAX_CANDIDATES = 16;
const REGISTERED_FIREFOX_INI_MAX_BYTES = 65536;
const GECKO_APP_ID = '{ec8030f7-c20a-464f-9b0e-13a3a9e97384}';
let installedBrowsersCache = null;
let registeredFirefoxCache = null;
let registeredFirefoxInFlight = null;
let registeredFirefoxGeneration = 0;

export function invalidateRegisteredFirefoxCache() {
  registeredFirefoxGeneration++;
  registeredFirefoxCache = null;
  registeredFirefoxInFlight = null;
}

export function invalidateInstalledBrowsersCache() {
  installedBrowsersCache = null;
  invalidateRegisteredFirefoxCache();
}

export function installedBrowsers(env = process.env) {
  if (env === process.env) {
    const envKey = `${env.ProgramFiles ?? ''}\0${env['ProgramFiles(x86)'] ?? ''}\0${env.LOCALAPPDATA ?? ''}`;
    const now = Date.now();
    if (installedBrowsersCache && installedBrowsersCache.envKey === envKey && installedBrowsersCache.expiresAt > now) {
      return [...installedBrowsersCache.value];
    }
    const found = Object.keys(BROWSER_EXES).filter(browser => browserExecutable(browser, env));
    installedBrowsersCache = { envKey, value: found, expiresAt: now + INSTALLED_BROWSERS_TTL_MS };
    return [...found];
  }
  return Object.keys(BROWSER_EXES).filter(browser => browserExecutable(browser, env));
}

// Single bounded read-only probe for official Mozilla Firefox installer registry
// entries (Version\Main\PathToExe and Uninstall\Mozilla Firefox*\InstallLocation)
// across HKLM/HKCU and 64/32-bit views. Never parses shell commands or touches disk.
const REGISTERED_FIREFOX_QUERY_SCRIPT = [
  "$ProgressPreference='SilentlyContinue'",
  '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
  '$fixed=@([IO.DriveInfo]::GetDrives()|Where-Object{$_.DriveType -eq [IO.DriveType]::Fixed}|ForEach-Object{$_.Name.Substring(0,1).ToUpperInvariant()})',
  '$fixedSet=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)',
  'foreach($d in $fixed){[void]$fixedSet.Add($d)}',
  '$seen=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)',
  '$cands=[Collections.Generic.List[string]]::new()',
  '$add={param($p) if($cands.Count -ge 16 -or -not ($p -is [string])){return}; $t=$p.Trim(); if($t.Length -lt 4 -or $t.Length -gt 260 -or $t[1] -ne ":" -or $t[2] -ne "\\"){return}; if(-not $fixedSet.Contains($t.Substring(0,1))){return}; if($seen.Add($t)){$cands.Add($t)}}',
  '$readStr={param($k,$n) try{if($k.GetValueKind($n) -eq [Microsoft.Win32.RegistryValueKind]::String){return $k.GetValue($n,$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)}}catch{}; return $null}',
  'foreach($hive in @([Microsoft.Win32.RegistryHive]::LocalMachine,[Microsoft.Win32.RegistryHive]::CurrentUser)){',
  '  foreach($view in @([Microsoft.Win32.RegistryView]::Registry64,[Microsoft.Win32.RegistryView]::Registry32)){',
  '    if($cands.Count -ge 16){break}',
  '    $base=$null',
  '    try{',
  '      $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey($hive,$view)',
  '      try{',
  '        $moz=$base.OpenSubKey("Software\\Mozilla\\Mozilla Firefox",$false)',
  '        if($null -ne $moz){',
  '          try{',
  '            $vers=[Collections.Generic.List[string]]::new()',
  '            $cv=& $readStr $moz "CurrentVersion"; if($cv){$vers.Add($cv)}',
  '            $subs=@(try{$moz.GetSubKeyNames()}catch{})',
  '            $lim=[Math]::Min($subs.Length,8)',
  '            for($i=0;$i -lt $lim;$i++){if(-not $vers.Contains($subs[$i])){$vers.Add($subs[$i])}}',
  '            foreach($v in $vers){',
  '              if($cands.Count -ge 16){break}',
  '              $main=$null',
  '              try{',
  '                $main=$moz.OpenSubKey($v+"\\Main",$false)',
  '                if($null -ne $main){& $add (& $readStr $main "PathToExe")}',
  '              }catch{}finally{if($null -ne $main){$main.Dispose()}}',
  '            }',
  '          }finally{$moz.Dispose()}',
  '        }',
  '      }catch{}',
  '      if($cands.Count -lt 16){',
  '        try{',
  '          $uninst=$base.OpenSubKey("Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",$false)',
  '          if($null -ne $uninst){',
  '            try{',
  '              $matched=0',
  '              $uSubs=@(try{$uninst.GetSubKeyNames()}catch{})',
  '              foreach($name in $uSubs){',
  '                if($cands.Count -ge 16 -or $matched -ge 8){break}',
  '                if(-not $name.StartsWith("Mozilla Firefox",[StringComparison]::OrdinalIgnoreCase)){continue}',
  '                $matched++',
  '                $sub=$null',
  '                try{',
  '                  $sub=$uninst.OpenSubKey($name,$false)',
  '                  if($null -ne $sub){',
  '                    $loc=& $readStr $sub "InstallLocation"',
  '                    if($loc -is [string] -and $loc.Trim()){& $add ($loc.Trim().TrimEnd("\\")+"\\firefox.exe")}',
  '                  }',
  '                }catch{}finally{if($null -ne $sub){$sub.Dispose()}}',
  '              }',
  '            }finally{$uninst.Dispose()}',
  '          }',
  '        }catch{}',
  '      }',
  '    }catch{}finally{if($null -ne $base){$base.Dispose()}}',
  '  }',
  '}',
  '[Console]::Write((@{candidates=@($cands);fixedDrives=@($fixed)}|ConvertTo-Json -Compress))',
].join('\n');

function readBoundedGeckoIni(iniPath) {
  let lst;
  try { lst = lstatSync(iniPath); } catch { return false; }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size > REGISTERED_FIREFOX_INI_MAX_BYTES) {
    return false;
  }
  let fd = null;
  try {
    fd = openSync(iniPath, 'r');
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size <= 0 || fst.size > REGISTERED_FIREFOX_INI_MAX_BYTES) return false;
    const buf = Buffer.allocUnsafe(fst.size);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, total);
      if (n <= 0) break;
      total += n;
    }
    const text = buf.subarray(0, total).toString('utf8');
    const app = /(?:^|\r?\n)\[App\]\s*\r?\n([\s\S]*?)(?=\r?\n\[|$)/i.exec(text)?.[1] ?? '';
    return new RegExp(`^ID=${GECKO_APP_ID.replace(/[{}]/g, '\\$&')}\\s*$`, 'mi').test(app);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function verifyRegisteredFirefoxExecutable(candidate, { fixedDrives } = {}) {
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length > 260) return false;
  // Strictly local drive-letter absolute path: reject UNC, device paths,
  // quotes/CLI arguments, ADS colons, forward slashes, control chars, and traversal.
  if (!/^[a-z]:\\/i.test(trimmed)) return false;
  if (trimmed.indexOf(':', 2) !== -1 || /[/"<>|?*\x00-\x1f]/.test(trimmed)) return false;
  const driveLetter = trimmed[0].toUpperCase();
  if (fixedDrives !== undefined && fixedDrives !== null) {
    const allowedDrives = fixedDrives instanceof Set
      ? fixedDrives
      : new Set(Array.isArray(fixedDrives) ? fixedDrives.map(d => String(d ?? '').trim().toUpperCase()) : []);
    if (!allowedDrives.has(driveLetter)) return false;
  }
  const segments = trimmed.slice(3).split('\\');
  if (segments.length < 1) return false;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || /[. ]$/.test(seg)) return false;
  }
  if (segments[segments.length - 1].toLowerCase() !== 'firefox.exe') return false;

  // Reject symlinks, junctions, and subst redirections along the entire path.
  let current = `${trimmed.slice(0, 2)}`;
  for (let i = 0; i < segments.length; i++) {
    current = `${current}\\${segments[i]}`;
    let st;
    try { st = lstatSync(current); } catch { return false; }
    if (st.isSymbolicLink()) return false;
    if (i < segments.length - 1) {
      if (!st.isDirectory()) return false;
    } else if (!st.isFile()) {
      return false;
    }
  }
  try {
    const resolved = realpathSync.native(trimmed);
    if (resolved.toLowerCase() !== trimmed.toLowerCase()) return false;
  } catch {
    return false;
  }

  const dir = path.win32.dirname(trimmed);
  if (readBoundedGeckoIni(path.win32.join(dir, 'application.ini'))) return true;
  const browserSubdir = path.win32.join(dir, 'browser');
  try {
    const subStat = lstatSync(browserSubdir);
    if (!subStat.isSymbolicLink() && subStat.isDirectory()) {
      return readBoundedGeckoIni(path.win32.join(browserSubdir, 'application.ini'));
    }
  } catch {}
  return false;
}

function queryRegisteredFirefoxCandidates(env = process.env) {
  return new Promise(resolve => {
    execFile(
      powershellExe(env),
      ['-NoProfile', '-NonInteractive', '-Command', REGISTERED_FIREFOX_QUERY_SCRIPT],
      { windowsHide: true, encoding: 'utf8', timeout: 4000, maxBuffer: 16384 },
      (error, stdout) => {
        if (error || typeof stdout !== 'string' || !stdout.trim()) {
          resolve({ candidates: [], fixedDrives: [] });
          return;
        }
        try {
          const parsed = JSON.parse(stdout.replace(/^\uFEFF/, '').trim());
          const candidates = Array.isArray(parsed?.candidates)
            ? parsed.candidates.filter(item => typeof item === 'string').slice(0, REGISTERED_FIREFOX_MAX_CANDIDATES)
            : [];
          const fixedDrives = Array.isArray(parsed?.fixedDrives)
            ? parsed.fixedDrives.filter(item => typeof item === 'string' && /^[a-z]$/i.test(item)).map(item => item.toUpperCase())
            : [];
          resolve({ candidates, fixedDrives });
        } catch {
          resolve({ candidates: [], fixedDrives: [] });
        }
      },
    );
  });
}

export async function detectRegisteredFirefox({
  env = process.env,
  query,
  platform = process.platform,
  inWsl = IN_WSL,
  fresh = false,
  useCache,
  ttlMs = REGISTERED_FIREFOX_TTL_MS,
} = {}) {
  if (platform !== 'win32' || inWsl) return false;
  if (browserExecutable('firefox', env)) return true;
  const hasCustomQuery = typeof query === 'function';
  if (env !== process.env && !hasCustomQuery) return false;
  const cacheActive = useCache !== undefined ? Boolean(useCache) : (env === process.env && !hasCustomQuery);
  const envKey = `${env.ProgramFiles ?? ''}\0${env['ProgramFiles(x86)'] ?? ''}\0${env.LOCALAPPDATA ?? ''}`;
  if (cacheActive) {
    if (fresh) {
      invalidateRegisteredFirefoxCache();
    } else {
      const now = Date.now();
      if (registeredFirefoxCache && registeredFirefoxCache.envKey === envKey && registeredFirefoxCache.expiresAt > now) {
        return registeredFirefoxCache.value;
      }
      if (registeredFirefoxInFlight && registeredFirefoxInFlight.envKey === envKey) {
        return registeredFirefoxInFlight.promise;
      }
    }
  }
  const probeGen = registeredFirefoxGeneration;
  const runProbe = async () => {
    try {
      const result = await (hasCustomQuery ? query(env) : queryRegisteredFirefoxCandidates(env));
      const rawCandidates = Array.isArray(result)
        ? result
        : (Array.isArray(result?.candidates) ? result.candidates : []);
      const fixedDrives = Array.isArray(result?.fixedDrives)
        ? new Set(result.fixedDrives.map(d => String(d ?? '').trim().toUpperCase()).filter(d => /^[A-Z]$/.test(d)))
        : (result?.fixedDrives instanceof Set ? result.fixedDrives : undefined);
      const bounded = rawCandidates.slice(0, REGISTERED_FIREFOX_MAX_CANDIDATES);
      for (const candidate of bounded) {
        if (verifyRegisteredFirefoxExecutable(candidate, { fixedDrives })) return true;
      }
      return false;
    } catch {
      return false;
    }
  };
  const promise = runProbe().then(found => {
    if (cacheActive) {
      if (probeGen === registeredFirefoxGeneration) {
        registeredFirefoxCache = { envKey, value: found, expiresAt: Date.now() + Math.max(0, Number(ttlMs) || 0) };
        return found;
      }
      if (registeredFirefoxCache && registeredFirefoxCache.envKey === envKey && registeredFirefoxCache.expiresAt > Date.now()) {
        return registeredFirefoxCache.value;
      }
      if (registeredFirefoxInFlight && registeredFirefoxInFlight.envKey === envKey && registeredFirefoxInFlight.promise !== promise) {
        return registeredFirefoxInFlight.promise;
      }
    }
    return found;
  }).finally(() => {
    if (cacheActive && registeredFirefoxInFlight && registeredFirefoxInFlight.promise === promise) {
      registeredFirefoxInFlight = null;
    }
  });
  if (cacheActive) {
    registeredFirefoxInFlight = { envKey, promise };
  }
  return promise;
}

export async function resolveInstalledBrowsersWithRegisteredFirefox({
  env = process.env,
  fresh = false,
  inWsl = IN_WSL,
  platform = process.platform,
  query,
  useCache,
  ttlMs,
} = {}) {
  const base = installedBrowsers(env);
  if (base.includes('firefox') || inWsl || platform !== 'win32') return base;
  const hasRegistered = await detectRegisteredFirefox({ env, fresh, inWsl, platform, query, useCache, ttlMs });
  return hasRegistered ? [...base, 'firefox'] : base;
}

const CUSTOM_BROWSER_EXES = Object.freeze({
  'chrome.exe': 'chrome',
  'msedge.exe': 'edge',
  'brave.exe': 'brave',
  'vivaldi.exe': 'chrome',
  'chromium.exe': 'chromium',
  'firefox.exe': 'firefox',
});

const CHANNEL_BROWSER_EXES = Object.freeze({
  chrome: [
    'Google/Chrome Beta/Application/chrome.exe',
    'Google/Chrome Dev/Application/chrome.exe',
    'Google/Chrome SxS/Application/chrome.exe',
  ],
  edge: [
    'Microsoft/Edge Beta/Application/msedge.exe',
    'Microsoft/Edge Dev/Application/msedge.exe',
    'Microsoft/Edge SxS/Application/msedge.exe',
  ],
});

const CHANNEL_USER_DATA_DIRS = Object.freeze({
  chrome: [
    'Google/Chrome Beta/User Data',
    'Google/Chrome Dev/User Data',
    'Google/Chrome SxS/User Data',
  ],
  edge: [
    'Microsoft/Edge Beta/User Data',
    'Microsoft/Edge Dev/User Data',
    'Microsoft/Edge SxS/User Data',
  ],
});

// Recognize a user-configured custom executable for HKCU native-host
// registration only when it is a local Chromium-family Chrome/Edge/Brave/
// Vivaldi/Chromium binary. openBrowserStore remains restricted to standard install roots.
export function extensionBrowserForPath(executable) {
  if (typeof executable !== 'string') return null;
  const trimmed = executable.trim();
  if (!trimmed || !/^[a-z]:[\\/]/i.test(trimmed)) return null;
  const baseName = path.win32.basename(trimmed).toLowerCase();
  let browser = CUSTOM_BROWSER_EXES[baseName];
  if (!browser) return null;
  try { if (!statSync(trimmed).isFile()) return null; } catch { return null; }
  if (browser === 'firefox') {
    return isGeckoExecutable(trimmed) ? 'firefox' : null;
  }
  if (isGeckoExecutable(trimmed) || !chromiumApplication(trimmed)) return null;
  if (baseName === 'chrome.exe') {
    const parentDir = path.win32.dirname(trimmed);
    const parentName = path.win32.basename(parentDir);
    const grandParentName = path.win32.basename(path.win32.dirname(parentDir));
    const candidateFolder = /^(?:application|app|bin)$/i.test(parentName) ? grandParentName : parentName;
    if (/chromium/i.test(candidateFolder) && !/\bchrome\b/i.test(candidateFolder)) {
      browser = 'chromium';
    }
  }
  return browser;
}

export function extensionBrowsersFor(settings, env = process.env) {
  const browsers = installedBrowsers(env);
  const custom = settings?.browserApp === 'custom' ? extensionBrowserForPath(settings.browserPath) : null;
  return custom && !browsers.includes(custom) ? [...browsers, custom] : browsers;
}

function siblingUserDataDir(executable) {
  if (typeof executable !== 'string' || !executable.trim()) return null;
  const candidate = path.resolve(path.dirname(executable.trim()), '..', 'User Data');
  try {
    return statSync(candidate).isDirectory() ? candidate : null;
  } catch {
    return null;
  }
}

function channelBrowserExecutables(browser, env) {
  const rels = Object.hasOwn(CHANNEL_BROWSER_EXES, browser) ? CHANNEL_BROWSER_EXES[browser] : [];
  if (!rels.length) return [];
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean);
  const out = [];
  for (const rel of rels) {
    for (const root of roots) {
      const file = path.join(root, rel);
      if (existsSync(file)) out.push(file);
    }
  }
  return out;
}

// Resolve portable profile roots (e.g. Chrome++ Data directories, sibling
// ../User Data folders, and Beta/Dev/Canary channels) for a browser from
// either a custom browserPath or standard install roots.
export function portableProfileDirsFor(browser, { settings, env = process.env, includeStandard = true } = {}) {
  if (!Object.hasOwn(USER_DATA_DIRS, browser)) return [];
  const dirs = [];
  const seen = new Set();
  const addDir = (dir) => {
    if (typeof dir !== 'string' || !dir.trim()) return;
    const norm = path.resolve(dir).toLowerCase();
    // INI-driven discovery must not probe UNC shares or device namespaces.
    if (norm.startsWith('\\\\') && !/^\\\\\?\\[a-z]:\\/.test(norm)) return;
    if (seen.has(norm)) return;
    seen.add(norm);
    dirs.push(dir);
  };
  if (settings?.browserApp === 'custom' && typeof settings?.browserPath === 'string' && extensionBrowserForPath(settings.browserPath) === browser) {
    addDir(chromePlusUserDataDir(settings.browserPath, env));
    addDir(siblingUserDataDir(settings.browserPath));
  }
  if (includeStandard) {
    const defaultStableNorm = env.LOCALAPPDATA
      ? path.resolve(path.join(env.LOCALAPPDATA, USER_DATA_DIRS[browser])).toLowerCase()
      : null;
    for (const exe of browserExecutables(browser, env)) {
      addDir(chromePlusUserDataDir(exe, env));
      const sib = siblingUserDataDir(exe);
      if (sib && (!defaultStableNorm || path.resolve(sib).toLowerCase() !== defaultStableNorm)) {
        addDir(sib);
      }
    }
    for (const exe of channelBrowserExecutables(browser, env)) {
      addDir(chromePlusUserDataDir(exe, env));
      addDir(siblingUserDataDir(exe));
    }
    if (env.LOCALAPPDATA && Object.hasOwn(CHANNEL_USER_DATA_DIRS, browser)) {
      for (const rel of CHANNEL_USER_DATA_DIRS[browser]) {
        const candidate = path.join(env.LOCALAPPDATA, rel);
        try {
          if (statSync(candidate).isDirectory()) addDir(candidate);
        } catch { }
      }
    }
  }
  return dirs;
}

// Serializes background extension-host setup calls and re-runs once when a
// settings change adds a custom Chromium browser path not yet registered.
export function createExtensionHostSetup({ install, browsersFor = extensionBrowsersFor, logger } = {}) {
  let latest = null;
  let activeJob = null;
  let activeBrowsers = new Set();
  let lastIssueTransient = false;
  const attemptedBrowsers = new Set();

  const run = settings => {
    const browsers = browsersFor(settings);
    if (activeJob && browsers.every(browser => activeBrowsers.has(browser))) return activeJob;
    const previous = activeJob;
    const merged = [...new Set([...activeBrowsers, ...browsers])];
    const runBrowsers = new Set(merged);
    const job = (previous ? previous.catch(() => {}) : Promise.resolve())
      .then(() => install(merged))
      .then(result => {
        if (result?.nativeHostIssue) {
          logger?.warn?.('dsh-computer-use-win: browser extension host %s', result.nativeHostIssue);
          if (result.nativeHostIssue === 'policy-blocked') {
            lastIssueTransient = false;
            for (const browser of merged) attemptedBrowsers.add(browser);
          } else {
            // Transient failures (e.g. launch-failed) must not permanently lock out ensure() retries.
            lastIssueTransient = true;
          }
        } else {
          lastIssueTransient = false;
          logger?.info?.('dsh-computer-use-win: browser extension host %o', result?.registrations);
          for (const browser of merged) {
            const status = result?.registrations?.[browser];
            if (status === 'added' || status === 'kept') attemptedBrowsers.add(browser);
          }
        }
        return result;
      })
      .finally(() => {
        if (activeJob === job) {
          activeJob = null;
          activeBrowsers = new Set();
        }
      });
    activeJob = job;
    activeBrowsers = runBrowsers;
    return job;
  };

  return {
    getResult: () => latest,
    ensure(settings) {
      const browsers = browsersFor(settings);
      if (latest && !lastIssueTransient && browsers.every(browser => attemptedBrowsers.has(browser) || activeBrowsers.has(browser))) return latest;
      const job = run(settings);
      const tracked = job.catch(error => {
        if (latest === tracked) latest = null;
        logger?.warn?.('dsh-computer-use-win: browser extension host setup failed: %s', error?.message ?? error);
      });
      latest = tracked;
      return tracked;
    },
    setup(settings) {
      const job = run(settings);
      const tracked = job.catch(() => {
        if (latest === tracked) latest = null;
      });
      latest = tracked;
      return job;
    },
  };
}

function openBrowserStore(browser, url) {
  const file = browserExecutable(browser, process.env);
  if (!file) throw new Error('Browser is not installed');
  return new Promise((resolve, reject) => {
    const child = spawn(file, [url], { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

// The plugin registers the host only where DSH really runs it. A test copies
// the plugin into the temporary folder, or loads it from a git checkout, and
// may not know about this: neither may write the real per-user registrations.
// WCU_BROWSER_EXTENSION_SETUP=0 turns the setup off, =1 forces it.
export function extensionSetupAllowed({ pluginRoot, home, env = process.env, tmp = os.tmpdir(), inWsl = IN_WSL } = {}) {
  if (inWsl) return false;
  if (env.WCU_BROWSER_EXTENSION_SETUP === '0') return false;
  if (env.WCU_BROWSER_EXTENSION_SETUP === '1') return true;
  if (process.platform !== 'win32' || !pluginRoot) return false;
  // The real path of the nearest existing folder, so short (8.3) names such
  // as ADMINI~1 in TEMP compare equal to long ones.
  const real = file => {
    let head = path.resolve(file), tail = '';
    for (;;) {
      try { return path.join(realpathSync.native(head), tail).toLowerCase(); } catch { }
      const parent = path.dirname(head);
      if (parent === head) return path.resolve(file).toLowerCase();
      tail = path.join(path.basename(head), tail); head = parent;
    }
  };
  const temp = real(tmp);
  const inTemp = file => { const resolved = real(file); return resolved === temp || resolved.startsWith(temp.endsWith(path.sep) ? temp : temp + path.sep); };
  if (inTemp(pluginRoot) || (home && inTemp(home))) return false;
  return !existsSync(path.join(pluginRoot, '.git'));
}

const OEM_ENCODINGS = Object.freeze({
  874: 'windows-874',
  932: 'shift_jis',
  936: 'gbk',
  949: 'euc-kr',
  950: 'big5',
  1250: 'windows-1250',
  1251: 'windows-1251',
  1252: 'windows-1252',
  1253: 'windows-1253',
  1254: 'windows-1254',
  1255: 'windows-1255',
  1256: 'windows-1256',
  1257: 'windows-1257',
  1258: 'windows-1258',
});

export const DEFENDER_RETRY_CODES = Object.freeze(['EPERM', 'EBUSY', 'EACCES']);
const DEFENDER_RETRY_SET = new Set(DEFENDER_RETRY_CODES);
export const DEFENDER_RENAME_DELAYS_MS = Object.freeze([50, 75, 100, 150, 200, 250, 325, 400]);

export function decodeRegOutput(bytes, oemCodePage) {
  if (typeof bytes === 'string') return bytes;
  if (!bytes || bytes.length === 0) return '';
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {}
  const pageNum = Number(oemCodePage);
  const label = OEM_ENCODINGS[pageNum] ?? (Number.isInteger(pageNum) && pageNum > 0 ? `cp${pageNum}` : 'gbk');
  try {
    return new TextDecoder(label).decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

export async function renameWithDefenderRetry(
  source,
  target,
  {
    renameFn = rename,
    delaysMs = DEFENDER_RENAME_DELAYS_MS,
    maxAttempts = DEFENDER_RENAME_DELAYS_MS.length,
    sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  } = {},
) {
  const attemptsLimit = Math.max(1, Number.isInteger(maxAttempts) ? maxAttempts : DEFENDER_RENAME_DELAYS_MS.length);
  let lastError;
  for (let attempt = 0; attempt < attemptsLimit; attempt++) {
    try {
      await renameFn(source, target);
      return { ok: true, attempts: attempt + 1 };
    } catch (error) {
      lastError = error;
      const code = error?.code;
      if (typeof code !== 'string' || !DEFENDER_RETRY_SET.has(code) || attempt + 1 >= attemptsLimit) {
        throw error;
      }
      const delayMs = Number.isFinite(delaysMs[attempt])
        ? delaysMs[attempt]
        : (delaysMs[delaysMs.length - 1] ?? 400);
      if (delayMs > 0) await sleep(delayMs);
    }
  }
  throw lastError;
}

export function buildHostCmdContent(executable, { hostDir = '', forceUtf8 = false } = {}) {
  const escapedExecutable = String(executable ?? '').replace(/%/g, '%%');
  const cmdLine = `@set ELECTRON_RUN_AS_NODE=1&& "${escapedExecutable}" "%~dp0host.mjs" %*\r\n`;
  const hasNonAscii = /[^\x00-\x7f]/.test(String(executable ?? '')) || /[^\x00-\x7f]/.test(String(hostDir ?? ''));
  if (forceUtf8 || hasNonAscii) {
    return `@echo off\r\n@chcp 65001 >nul\r\n${cmdLine}`;
  }
  return cmdLine;
}

const windowsRoot = (env = process.env) => env.SystemRoot || env.WINDIR || 'C:\\Windows';
const powershellExe = (env = process.env) => path.join(windowsRoot(env), 'System32/WindowsPowerShell/v1.0/powershell.exe');
const regExe = (env = process.env) => process.platform === 'win32'
  ? path.win32.join(windowsRoot(env), 'System32', 'reg.exe')
  : 'reg';

let cachedOemCodePage;
function runRegRaw(args, { timeout = 10000 } = {}) {
  const bin = regExe();
  return new Promise(resolve => execFile(bin, args, { windowsHide: true, encoding: 'buffer', timeout }, (error, stdout) => {
    resolve({ status: error ? (error.code ?? 1) : 0, stdout: stdout ?? Buffer.alloc(0) });
  }));
}

async function detectOemCodePage() {
  if (cachedOemCodePage !== undefined) return cachedOemCodePage;
  const res = await runRegRaw(['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'OEMCP'], { timeout: 5000 });
  const match = /OEMCP\s+REG_SZ\s+(\d+)/.exec(res.stdout.toString('latin1'));
  cachedOemCodePage = match ? Number(match[1]) : 936;
  return cachedOemCodePage;
}

export function readRegistryDefaultValueUtf8(key) {
  if (process.platform !== 'win32' || typeof key !== 'string' || !key.trim()) return Promise.resolve(null);
  const psPath = key.replace(/^HKCU\\/i, 'Registry::HKEY_CURRENT_USER\\').replace(/^HKLM\\/i, 'Registry::HKEY_LOCAL_MACHINE\\');
  const ps = powershellExe();
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$v = (Get-ItemProperty -LiteralPath $env:WCU_REG_KEY_PATH -Name "(default)")."(default)"',
    'if ($null -ne $v) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$v)) }',
  ].join('; ');
  return new Promise(resolve => execFile(ps, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], {
    windowsHide: true,
    timeout: 8000,
    encoding: 'utf8',
    env: { ...process.env, WCU_REG_KEY_PATH: psPath },
  }, (error, stdout) => {
    if (error) return resolve(null);
    const b64 = String(stdout ?? '').trim().split(/\s+/).pop();
    if (!b64) return resolve(null);
    try { resolve(Buffer.from(b64, 'base64').toString('utf8').trim()); } catch { resolve(null); }
  }));
}

export async function runReg(...args) {
  const { status, stdout } = await runRegRaw(args);
  if (!stdout || stdout.length === 0) return { status, stdout: '' };
  let decoded;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(stdout);
  } catch {
    decoded = decodeRegOutput(stdout, await detectOemCodePage());
  }
  return { status, stdout: decoded };
}
const manifestVersion = async folder => { try { return JSON.parse(await readFile(path.join(folder, 'manifest.json'), 'utf8')).version; } catch { return null; } };

function assertNoAncestorReparsePoints(targetPath, label = 'extension storage path') {
  const resolved = path.resolve(targetPath);
  const chain = [];
  let cur = resolved;
  for (;;) {
    chain.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  chain.reverse();
  for (const dir of chain) {
    let st = null;
    try {
      st = lstatSync(dir);
    } catch (error) {
      if (error?.code === 'ENOENT') break;
      throw error;
    }
    if (st.isSymbolicLink()) {
      const err = new Error(`Refusing symlink or junction in ${label}: ${dir}`);
      err.code = 'ELOOP';
      throw err;
    }
    if (!st.isDirectory()) {
      const err = new Error(`Expected directory in ${label}: ${dir}`);
      err.code = 'ENOTDIR';
      throw err;
    }
  }
}

function assertNotSymlinkFile(filePath, label = 'target file') {
  let st = null;
  try {
    st = lstatSync(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (st.isSymbolicLink()) {
    const err = new Error(`Refusing symlink or junction for ${label}: ${filePath}`);
    err.code = 'ELOOP';
    throw err;
  }
  if (st.isDirectory() || !st.isFile()) {
    const err = new Error(`Refusing directory or non-regular file for ${label}: ${filePath}`);
    err.code = 'EISDIR';
    throw err;
  }
  return st;
}

function assertNoSymlinksInTree(rootDir, label = 'directory') {
  let rootStat = null;
  try {
    rootStat = lstatSync(rootDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  if (rootStat.isSymbolicLink()) {
    const err = new Error(`Refusing symlink or junction at ${label}: ${rootDir}`);
    err.code = 'ELOOP';
    throw err;
  }
  if (!rootStat.isDirectory()) {
    const err = new Error(`Expected directory at ${label}: ${rootDir}`);
    err.code = 'ENOTDIR';
    throw err;
  }
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let names;
    try {
      names = readdirSync(dir);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        const err = new Error(`Refusing symlink or junction inside ${label}: ${full}`);
        err.code = 'ELOOP';
        throw err;
      }
      if (st.isDirectory()) stack.push(full);
    }
  }
}

// The browser keeps loading an unpacked extension from this folder, so the
// folder itself stays: files are overwritten in place, files the new version
// dropped are removed, and manifest.json, which carries the version the
// extension compares, is written last.
async function filesIn(root, dir = '') {
  const entries = await readdir(path.join(root, dir), { withFileTypes: true }).catch(() => []);
  return (await Promise.all(entries.map(entry => entry.isDirectory() ? filesIn(root, path.join(dir, entry.name)) : [path.join(dir, entry.name)]))).flat();
}
async function folderHash(root) {
  const hash = createHash('sha256');
  for (const file of (await filesIn(root)).sort()) hash.update(file.replaceAll('\\', '/') + '\0').update(await readFile(path.join(root, file))).update('\0');
  return hash.digest('hex');
}
async function refreshFolder(source, target, { renameFn = rename, retryDelaysMs = DEFENDER_RENAME_DELAYS_MS } = {}) {
  assertNoAncestorReparsePoints(target, 'browser extension directory');
  assertNoSymlinksInTree(target, 'browser extension directory');
  const wanted = await filesIn(source);
  const copyFileSafely = async (relFile) => {
    const src = path.join(source, relFile);
    const dest = path.join(target, relFile);
    const destDir = path.dirname(dest);
    assertNoAncestorReparsePoints(destDir, 'browser extension subdirectory');
    await mkdir(destDir, { recursive: true });
    assertNotSymlinkFile(dest, `browser extension file ${relFile}`);
    const tmp = `${dest}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await copyFile(src, tmp, fsConstants.COPYFILE_EXCL);
      assertNotSymlinkFile(dest, `browser extension file ${relFile}`);
      await renameWithDefenderRetry(tmp, dest, { renameFn, delaysMs: retryDelaysMs });
    } finally {
      await rm(tmp, { force: true }).catch(() => { });
    }
  };
  for (const file of wanted.filter(file => file !== 'manifest.json')) {
    await copyFileSafely(file);
  }
  const keep = new Set(wanted.map(file => file.toLowerCase()));
  for (const file of await filesIn(target)) {
    if (!keep.has(file.toLowerCase())) {
      const stale = path.join(target, file);
      assertNotSymlinkFile(stale, `stale browser extension file ${file}`);
      await rm(stale, { force: true });
    }
  }
  await copyFileSafely('manifest.json');
}
export async function registeredValue(reg, key, { expected } = {}) {
  const result = await reg('query', key, '/ve');
  const rawOut = result?.stdout;
  const text = Buffer.isBuffer(rawOut) ? decodeRegOutput(rawOut, await detectOemCodePage()) : String(rawOut ?? '');
  const parsed = /REG_SZ\s+(.+)\s*$/m.exec(text)?.[1]?.trim();
  if (parsed && expected && parsed === expected) return parsed;
  // On non-CJK OEM code pages (e.g. CP437 English Windows with a CJK username),
  // reg.exe replaces unmappable characters with '?'. Fall back to hidden UTF-8
  // PowerShell registry read only when reg.exe output looks lossy or mismatched.
  if (reg === runReg && process.platform === 'win32' && (!parsed || parsed.includes('?') || parsed.includes('\uFFFD') || (expected && /[^\x00-\x7f]/.test(expected) && parsed !== expected))) {
    const utf8Val = await readRegistryDefaultValueUtf8(key);
    if (utf8Val !== null) return utf8Val;
  }
  return parsed;
}
const registered = async (reg, key, expected) => registeredValue(reg, key, { expected });

// Coalesces operations within a single call for browsers that share a physical
// Windows registry key (e.g. Chrome and Brave) so installs/queries/uninstalls
// touch each key once while preserving per-browser result entries.
async function mapRegistryKeys(browsers, hostName, manifestFor, action) {
  const pending = new Map();
  return Object.fromEntries(await Promise.all(browsers.map(async browser => {
    const key = `${REGISTRY_ROOTS[browser]}\\${hostName}`;
    const targetManifest = manifestFor(browser);
    const dedupKey = `${key.toLowerCase()}\0${targetManifest}`;
    if (!pending.has(dedupKey)) pending.set(dedupKey, Promise.resolve().then(() => action(key, targetManifest)));
    return [browser, await pending.get(dedupKey)];
  })));
}

async function firefoxSourceEntries(pluginRoot) {
  const fxSource = path.join(pluginRoot, 'extension-firefox');
  const sharedSource = path.join(pluginRoot, 'extension');
  if (!existsSync(path.join(fxSource, 'manifest.json'))) return null;
  const fxFiles = await filesIn(fxSource);
  const map = new Map();
  for (const rel of FIREFOX_SHARED_FILES) {
    const abs = path.join(sharedSource, rel);
    if (!existsSync(abs)) {
      throw new Error(`Missing required shared file for Firefox extension: ${rel}`);
    }
    map.set(rel.replaceAll('\\', '/'), abs);
  }
  for (const rel of fxFiles) {
    const norm = rel.replaceAll('\\', '/');
    map.set(norm, path.join(fxSource, rel));
  }
  return map;
}

async function firefoxSourceHash(entries) {
  const hash = createHash('sha256');
  for (const rel of [...entries.keys()].sort()) {
    hash.update(rel + '\0').update(await readFile(entries.get(rel))).update('\0');
  }
  return hash.digest('hex');
}

async function refreshMappedFolder(entries, target, { renameFn = rename, retryDelaysMs = DEFENDER_RENAME_DELAYS_MS } = {}) {
  assertNoAncestorReparsePoints(target, 'firefox browser extension directory');
  assertNoSymlinksInTree(target, 'firefox browser extension directory');
  const wanted = [...entries.keys()];
  const copyEntry = async (relFile) => {
    const src = entries.get(relFile);
    const dest = path.join(target, relFile);
    const destDir = path.dirname(dest);
    assertNoAncestorReparsePoints(destDir, 'firefox browser extension subdirectory');
    await mkdir(destDir, { recursive: true });
    assertNotSymlinkFile(dest, `firefox browser extension file ${relFile}`);
    const tmp = `${dest}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await copyFile(src, tmp, fsConstants.COPYFILE_EXCL);
      assertNotSymlinkFile(dest, `firefox browser extension file ${relFile}`);
      await renameWithDefenderRetry(tmp, dest, { renameFn, delaysMs: retryDelaysMs });
    } finally {
      await rm(tmp, { force: true }).catch(() => { });
    }
  };
  for (const file of wanted.filter(file => file !== 'manifest.json')) {
    await copyEntry(file);
  }
  const keep = new Set(wanted.map(file => file.replaceAll('/', path.sep).toLowerCase()));
  for (const file of await filesIn(target)) {
    if (!keep.has(file.toLowerCase())) {
      const stale = path.join(target, file);
      assertNotSymlinkFile(stale, `stale firefox browser extension file ${file}`);
      await rm(stale, { force: true });
    }
  }
  if (entries.has('manifest.json')) await copyEntry('manifest.json');
}

const PROTECTED_RESET_ENV_VARS = Object.freeze([
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'SystemRoot',
  'WINDIR',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'TEMP',
  'TMP',
]);

function normalizeWinPathForCompare(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  let resolved;
  try {
    resolved = realpathSync.native(rawPath);
  } catch {
    resolved = path.resolve(rawPath);
  }
  return /^[A-Za-z]:\\$/.test(resolved) ? resolved.toLowerCase() : resolved.replace(/[\\/]+$/, '').toLowerCase();
}

function assertSafeResetTargetPath(targetPath, env = process.env) {
  const fail = (message) => {
    const err = new Error(message);
    err.code = 'WCU_ACL_RESET_UNSAFE_PATH';
    throw err;
  };
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    fail('Extension storage reset target path is required.');
  }
  if (targetPath.startsWith('\\\\') || targetPath.startsWith('//')) {
    fail(`Refusing UNC or device path for extension storage ACL reset: ${targetPath}`);
  }
  if (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(targetPath)) {
    fail(`Extension storage ACL reset target must be a local drive path: ${targetPath}`);
  }
  if (targetPath.includes('..')) {
    fail(`Refusing relative traversal in extension storage ACL reset target: ${targetPath}`);
  }
  const resolved = path.resolve(targetPath);
  const parsedRoot = path.parse(resolved).root;
  const trimmed = resolved.replace(/[\\/]+$/, '');
  if (!trimmed || trimmed.toLowerCase() === parsedRoot.replace(/[\\/]+$/, '').toLowerCase()) {
    fail(`Refusing drive root for extension storage ACL reset: ${resolved}`);
  }
  const cmp = normalizeWinPathForCompare(resolved);
  const checkProtected = (label, raw) => {
    const norm = normalizeWinPathForCompare(raw);
    if (!norm || /^[a-z]:\\$/.test(norm)) return;
    if (cmp === norm) {
      fail(`Refusing protected system or profile root (${label}) for extension storage ACL reset: ${resolved}`);
    }
  };
  for (const sourceEnv of env === process.env ? [env] : [env, process.env]) {
    if (!sourceEnv) continue;
    for (const varName of PROTECTED_RESET_ENV_VARS) {
      const envVal = sourceEnv[varName];
      if (!envVal) continue;
      checkProtected(varName, envVal);
    }
    if (sourceEnv.LOCALAPPDATA) {
      checkProtected('AppData', path.dirname(path.resolve(sourceEnv.LOCALAPPDATA)));
    }
    if (sourceEnv.APPDATA) {
      checkProtected('AppData', path.dirname(path.resolve(sourceEnv.APPDATA)));
    }
    if (sourceEnv.USERPROFILE) {
      const userProfile = path.resolve(sourceEnv.USERPROFILE);
      checkProtected('Users', path.dirname(userProfile));
      checkProtected('AppData', path.join(userProfile, 'AppData'));
      checkProtected('Desktop', path.join(userProfile, 'Desktop'));
      checkProtected('Documents', path.join(userProfile, 'Documents'));
    }
  }
  const leaf = path.basename(trimmed).toLowerCase();
  const realLeaf = path.basename(cmp).toLowerCase();
  if (leaf !== 'dsh-computer-use-win' || realLeaf !== 'dsh-computer-use-win') {
    fail(`Refusing unexpected extension storage ACL reset leaf directory: ${resolved}`);
  }
  return resolved;
}

export async function resetExtensionStorageAcl({ pluginRoot, localAppData, confirmExplicit = false, env = process.env } = {}) {
  if (confirmExplicit !== true) {
    const err = new Error('Explicit user confirmation (confirmExplicit: true) is required before resetting extension storage ACL.');
    err.code = 'WCU_ACL_RESET_CONFIRMATION_REQUIRED';
    throw err;
  }
  if (localAppData !== undefined && (typeof localAppData !== 'string' || !localAppData.trim())) {
    const err = new Error('Invalid localAppData path for extension storage ACL reset.');
    err.code = 'WCU_ACL_RESET_UNSAFE_PATH';
    throw err;
  }
  if (localAppData === undefined) {
    const logicalBase = sharedExtensionDataPath(env);
    if (lstatSync(logicalBase, { throwIfNoEntry: false })?.isSymbolicLink()) {
      const err = new Error(`Refusing symlink or junction at extension storage root: ${logicalBase}`);
      err.code = 'ELOOP';
      throw err;
    }
  }
  const paths = extensionPaths(localAppData, env);
  if (typeof paths.base !== 'string' || paths.base.startsWith('\\\\') || paths.base.startsWith('//') || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(paths.base))) {
    const err = new Error(`Refusing unsafe extension storage root for ACL reset: ${paths.base}`);
    err.code = 'WCU_ACL_RESET_UNSAFE_PATH';
    throw err;
  }
  assertNoAncestorReparsePoints(paths.base, 'extension storage root');
  const resolvedRoot = assertSafeResetTargetPath(paths.base, env);
  if (process.platform !== 'win32') {
    return { ok: true, reset: false, root: resolvedRoot };
  }
  const powershell = powershellExe(env);
  const initScript = path.join(pluginRoot || DEFAULT_PLUGIN_ROOT, 'scripts', 'init-extension-storage.ps1');
  await new Promise((resolve, reject) => execFile(
    powershell,
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', initScript, '-Mode', 'ResetExisting', '-ConfirmExplicit', '-Root', resolvedRoot],
    { windowsHide: true, timeout: 45000, env },
    (error, _stdout, stderr) => {
      if (!error) return resolve();
      const detail = String(stderr || '').trim() || error.message;
      const err = new Error(detail);
      if (detail.includes('[WCU-ACL-OWNER-DENIED]')) err.code = 'WCU_ACL_RESET_OWNER_DENIED';
      else if (detail.includes('[WCU-ACL-REPARSE-DENIED]') || detail.includes('[WCU-ACL-HARDLINK-DENIED]')) err.code = 'ELOOP';
      else if (detail.includes('[WCU-ACL-UNSAFE-PATH]')) err.code = 'WCU_ACL_RESET_UNSAFE_PATH';
      else if (detail.includes('[WCU-ACL-CONFIRM-REQUIRED]')) err.code = 'WCU_ACL_RESET_CONFIRMATION_REQUIRED';
      else if (error.killed || error.code === 'ETIMEDOUT' || error.signal === 'SIGTERM') {
        err.code = 'ETIMEDOUT';
        err.killed = Boolean(error.killed);
        if (error.signal) err.signal = error.signal;
      }
      reject(err);
    },
  ));
  return { ok: true, reset: true, root: resolvedRoot };
}

// Idempotent: unchanged files and registrations are left alone, so running it
// at every DSH start costs a few file reads and one registry query per
// browser, all off DSH's main thread.
export async function installExtensionHost({ pluginRoot, executable = process.execPath, localAppData, hostName = HOST_NAME, ids = extensionIds(),
  firefoxIds = [FIREFOX_EXTENSION_ID],
  browsers = installedBrowsers(), pipe = extensionPipe(), reg = runReg, native = true, allowNodeFallback, compile = compileWithCsc, probe = probeNativeHost,
  renameFn = rename, retryDelaysMs = DEFENDER_RENAME_DELAYS_MS, forceUtf8HostCmd = false,
  createPrivateAcl = (process.platform === 'win32' && localAppData === undefined) } = {}) {
  if (localAppData === undefined) {
    const logicalBase = sharedExtensionDataPath();
    if (lstatSync(logicalBase, { throwIfNoEntry: false })?.isSymbolicLink()) {
      const err = new Error(`Refusing symlink or junction at extension storage root: ${logicalBase}`);
      err.code = 'ELOOP';
      throw err;
    }
  }
  const paths = extensionPaths(localAppData);
  // Fail closed BEFORE mkdir if any existing ancestor or target root is a symlink/junction.
  assertNoAncestorReparsePoints(paths.base, 'extension storage root');
  if (createPrivateAcl && process.platform === 'win32' && !existsSync(paths.base)) {
    const powershell = powershellExe();
    const initScript = path.join(pluginRoot || DEFAULT_PLUGIN_ROOT, 'scripts', 'init-extension-storage.ps1');
    await new Promise((resolve, reject) => execFile(
      powershell,
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', initScript, '-Mode', 'CreatePrivate', '-Root', path.resolve(paths.base)],
      { windowsHide: true, timeout: 15000 },
      (error, _stdout, stderr) => {
        if (!error) return resolve();
        const detail = String(stderr || '').trim() || error.message;
        const err = new Error(detail);
        if (detail.includes('[WCU-ACL-REPARSE-DENIED]') || detail.includes('[WCU-ACL-HARDLINK-DENIED]')) err.code = 'ELOOP';
        else if (detail.includes('[WCU-ACL-UNSAFE-PATH]')) err.code = 'WCU_ACL_UNSAFE_PATH';
        reject(err);
      },
    ));
  } else {
    await mkdir(paths.base, { recursive: true });
  }
  if (process.platform === 'win32' && localAppData === undefined) {
    const powershell = powershellExe();
    const check = path.join(pluginRoot, 'scripts', 'check-extension-storage.ps1');
    // Pass the unresolved path so check-extension-storage.ps1 inspects the root's own
    // ReparsePoint attribute instead of dereferencing a symlink/junction at paths.base.
    await new Promise((resolve, reject) => execFile(powershell, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', check, '-Root', path.resolve(paths.base)],
      { windowsHide: true, timeout: 15000 }, (error, _stdout, stderr) => {
        if (!error) return resolve();
        const rawDetail = String(stderr || '').trim() || error.message;
        const classified = classifyStorageSecurityError({
          stderr: String(stderr || ''),
          message: String(error?.message || ''),
          code: error?.code,
          killed: error?.killed,
          signal: error?.signal,
        }, { includeRawSid: false });
        const safeDetail = classified.kind === 'check_failed'
          ? `[WCU-STORAGE-CHECK:${classified.category.toUpperCase()}] Storage security verification did not complete (${classified.errorCode}).`
          : rawDetail;
        const err = new Error(safeDetail);
        if (classified.kind === 'reparse_point') {
          err.code = 'ELOOP';
          err.nativeHostIssue = 'reparse-point';
          if (classified.ruleHint) err.aclRuleHint = classified.ruleHint;
        } else if (classified.kind === 'acl_violation') {
          err.code = 'STORAGE_ACL_DENIED';
          err.nativeHostIssue = 'acl-failed';
          if (classified.ruleHint) err.aclRuleHint = classified.ruleHint;
        } else {
          err.code = classified.errorCode;
          err.nativeHostIssue = 'acl-check-failed';
        }
        reject(err);
      }));
  }
  assertNoAncestorReparsePoints(paths.host, 'browser host directory');
  await mkdir(paths.host, { recursive: true });
  assertNoSymlinksInTree(paths.host, 'browser host directory');
  assertNoSymlinksInTree(paths.extension, 'browser extension directory');
  assertNoSymlinksInTree(paths.firefoxExtension, 'firefox browser extension directory');
  const write = async (file, text, label = path.basename(file)) => {
    assertNoAncestorReparsePoints(path.dirname(file), `${label} directory`);
    assertNotSymlinkFile(file, label);
    let old = null;
    try { old = await readFile(file, 'utf8'); } catch { }
    if (old === text) return;
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, text, { encoding: 'utf8', flag: 'wx' });
      assertNotSymlinkFile(file, label);
      await renameWithDefenderRetry(tmp, file, { renameFn, delaysMs: retryDelaysMs });
    } finally {
      await rm(tmp, { force: true }).catch(() => { });
    }
  };
  // The extension copy changes only when the plugin brings other files: a new
  // version, or changed files under the same version (a forgotten version
  // bump must not leave users on old code). The hash of the copied files is
  // kept beside the host, not in the folder the browser loads.
  const source = path.join(pluginRoot, 'extension');
  const shippedVersion = await manifestVersion(source);
  const shippedHash = await folderHash(source);
  const stampFile = path.join(paths.host, 'extension-copy.json');
  assertNotSymlinkFile(stampFile, 'extension copy stamp file');
  let stamp = null; try { stamp = JSON.parse(await readFile(stampFile, 'utf8')); } catch { }
  const isValidHostSourceHash = (val) => typeof val === 'string' && /^[0-9a-f]{12}$/.test(val);
  const buildStampPayload = ({ fallbackMode = null, fallbackToNodeHost = false, hostSourceHash = null } = {}) => {
    const payload = {
      ...(shippedVersion ? { version: shippedVersion } : {}),
      ...(shippedHash ? { hash: shippedHash } : {}),
    };
    if (fallbackMode === 'node-policy-blocked' && fallbackToNodeHost === true && isValidHostSourceHash(hostSourceHash)) {
      payload.fallbackMode = 'node-policy-blocked';
      payload.fallbackToNodeHost = true;
      payload.hostSourceHash = hostSourceHash;
    }
    return JSON.stringify(payload) + '\n';
  };
  let extensionUpdated = false;
  if (shippedVersion && (await manifestVersion(paths.extension) !== shippedVersion || stamp?.hash !== shippedHash)) {
    await refreshFolder(source, paths.extension, { renameFn, retryDelaysMs });
    const preservedFallback =
      stamp?.fallbackMode === 'node-policy-blocked' &&
      stamp?.fallbackToNodeHost === true &&
      isValidHostSourceHash(stamp?.hostSourceHash)
        ? { fallbackMode: 'node-policy-blocked', fallbackToNodeHost: true, hostSourceHash: stamp.hostSourceHash }
        : {};
    await write(stampFile, buildStampPayload(preservedFallback), 'extension copy stamp file');
    extensionUpdated = true;
  }
  let firefoxExtensionVersion = null;
  let firefoxExtensionUpdated = false;
  const fxEntries = await firefoxSourceEntries(pluginRoot);
  if (fxEntries) {
    firefoxExtensionVersion = await manifestVersion(path.join(pluginRoot, 'extension-firefox'));
    const fxHash = await firefoxSourceHash(fxEntries);
    const fxStampFile = path.join(paths.host, 'firefox-extension-copy.json');
    assertNotSymlinkFile(fxStampFile, 'firefox extension copy stamp file');
    let fxStamp = null; try { fxStamp = JSON.parse(await readFile(fxStampFile, 'utf8')); } catch { }
    if (firefoxExtensionVersion && (await manifestVersion(paths.firefoxExtension) !== firefoxExtensionVersion || fxStamp?.hash !== fxHash)) {
      await refreshMappedFolder(fxEntries, paths.firefoxExtension, { renameFn, retryDelaysMs });
      await write(fxStampFile, JSON.stringify({ version: firefoxExtensionVersion, hash: fxHash }) + '\n', 'firefox extension copy stamp file');
      firefoxExtensionUpdated = true;
    }
  }
  const manifest = path.join(paths.host, hostName + '.json');
  const firefoxManifest = path.join(paths.host, hostName + '.firefox.json');
  assertNotSymlinkFile(manifest, 'native host manifest');
  assertNotSymlinkFile(firefoxManifest, 'firefox native host manifest');
  const setup = {
    pipe,
    secretFile: paths.secretFile,
    manifest,
    firefoxManifest,
    extension: paths.installFolder,
    extensionVersion: shippedVersion,
    extensionUpdated,
    ...(fxEntries ? { firefoxExtension: paths.firefoxInstallFolder, firefoxExtensionVersion, firefoxExtensionUpdated } : {}),
  };
  let existingWorkingManifest = false;
  let existingWorkingCompiledExe = false;
  try {
    const existing = JSON.parse(await readFile(manifest, 'utf8'));
    const existingProg = typeof existing?.path === 'string' ? existing.path.trim() : '';
    if (existingProg && !path.isAbsolute(existingProg) && !existingProg.includes('..') && existsSync(path.join(paths.host, existingProg))) {
      existingWorkingManifest = true;
      if (/^browser-host-[^\\/]+\.exe$/i.test(existingProg)) {
        existingWorkingCompiledExe = true;
      }
    }
  } catch { }
  const hostSourceHash = native ? await nativeHostSourceHash(pluginRoot) : null;
  const fallbackStampHit = Boolean(
    native &&
    allowNodeFallback !== false &&
    !existingWorkingCompiledExe &&
    stamp?.fallbackMode === 'node-policy-blocked' &&
    stamp?.fallbackToNodeHost === true &&
    typeof stamp.hostSourceHash === 'string' &&
    /^[0-9a-f]{12}$/.test(stamp.hostSourceHash) &&
    Boolean(hostSourceHash) &&
    stamp.hostSourceHash === hostSourceHash,
  );
  let compiled = null;
  let usedNodePolicyFallback = false;
  if (fallbackStampHit) {
    usedNodePolicyFallback = true;
  } else if (native) {
    const compileResult = await compileHost({ pluginRoot, folder: paths.host, compile, renameFn, retryDelaysMs });
    compiled = compileResult.program;
    let nativeHostIssue = compileResult.issue;
    if (!nativeHostIssue && compiled) {
      try { nativeHostIssue = await probe(path.join(paths.host, compiled)); } catch { nativeHostIssue = 'launch-failed'; }
    }
    if (nativeHostIssue === 'policy-blocked') {
      const canFallbackOnPolicyBlocked =
        allowNodeFallback === true
        || (
          allowNodeFallback !== false &&
          (!existingWorkingManifest || (!existingWorkingCompiledExe && stamp?.fallbackMode === 'node-policy-blocked' && stamp?.fallbackToNodeHost === true))
        );
      if (!canFallbackOnPolicyBlocked) {
        // Leave existing working registrations and their files alone. A denied
        // launch is different from having no compiled host to attempt.
        return { ...setup, program: null, nativeHostIssue, registrations: {} };
      }
      if (compiled) {
        const blockedExe = path.join(paths.host, compiled);
        assertNotSymlinkFile(blockedExe, compiled);
        await rm(blockedExe, { force: true }).catch(() => { });
      }
      compiled = null;
      usedNodePolicyFallback = true;
    } else if (nativeHostIssue) {
      // Leave existing working registrations and their files alone. A denied
      // launch is different from having no compiled host to attempt.
      return { ...setup, program: null, nativeHostIssue, registrations: {} };
    }
  }
  await write(path.join(paths.host, 'host.mjs'), await readFile(path.join(pluginRoot, 'extension-host', 'host.mjs'), 'utf8'));
  // Keep the native host and its secret together in the user's private plugin data.
  // Reject symlinks/directories with lstatSync; rebuild if missing or corrupted (non-32-byte).
  let secretStat = null;
  try {
    secretStat = lstatSync(paths.secretFile);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (secretStat) {
    if (secretStat.isSymbolicLink()) {
      const err = new Error('Refusing symlink for browser host secret file.');
      err.code = 'ELOOP';
      throw err;
    }
    if (secretStat.isDirectory() || !secretStat.isFile()) {
      const err = new Error('Refusing directory or non-regular file for browser host secret file.');
      err.code = 'EISDIR';
      throw err;
    }
  }
  const secretOk = Boolean(secretStat && secretStat.size === 32);
  if (!secretOk) {
    if (!secretStat) {
      await writeFile(paths.secretFile, randomBytes(32), { flag: 'wx' }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    } else {
      const tmpSecret = `${paths.secretFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        await writeFile(tmpSecret, randomBytes(32));
        await renameWithDefenderRetry(tmpSecret, paths.secretFile, { renameFn, delaysMs: retryDelaysMs });
      } finally {
        await rm(tmpSecret, { force: true }).catch(() => { });
      }
    }
  }
  await write(paths.config, JSON.stringify({ pipe, secretFile: paths.secretFile, extensionDir: paths.installFolder }, null, 1) + '\n');
  // DSH Desktop is Electron: ELECTRON_RUN_AS_NODE lets it run the host script.
  // That stays as the fallback; the small compiled host is preferred.
  await write(path.join(paths.host, 'host.cmd'), buildHostCmdContent(executable, { hostDir: paths.host, forceUtf8: forceUtf8HostCmd }));
  const program = compiled ?? 'host.cmd';
  await write(manifest, JSON.stringify({ name: hostName, description: 'DSH Computer Use browser host', path: program, type: 'stdio',
    allowed_origins: ids.map(id => `chrome-extension://${id}/`) }, null, 1) + '\n');
  const validFirefoxIds = [...new Set((Array.isArray(firefoxIds) ? firefoxIds : [FIREFOX_EXTENSION_ID]).filter(id => typeof id === 'string' && id.trim()))];
  if (fxEntries || browsers.includes('firefox')) {
    await write(firefoxManifest, JSON.stringify({ name: hostName, description: 'CUWin Computer Use browser host (Firefox)', path: program, type: 'stdio',
      allowed_extensions: validFirefoxIds.length ? validFirefoxIds : [FIREFOX_EXTENSION_ID] }, null, 1) + '\n');
  }
  const registrations = await mapRegistryKeys(
    browsers,
    hostName,
    browser => (browser === 'firefox' ? firefoxManifest : manifest),
    async (key, targetManifest) => {
      if (await registered(reg, key, targetManifest) === targetManifest) return 'kept';
      return (await reg('add', key, '/ve', '/t', 'REG_SZ', '/d', targetManifest, '/f')).status === 0 ? 'added' : 'failed';
    },
  );
  if (usedNodePolicyFallback) {
    await write(
      stampFile,
      buildStampPayload({ fallbackMode: 'node-policy-blocked', fallbackToNodeHost: true, hostSourceHash }),
      'extension copy stamp file',
    );
  } else if (native && compiled && (stamp?.fallbackMode || stamp?.fallbackToNodeHost || stamp?.hostSourceHash)) {
    await write(stampFile, buildStampPayload(), 'extension copy stamp file');
  }
  if (compiled) for (const entry of await readdir(paths.host)) {
    if (/^browser-host-[0-9a-f]{12}\.exe$/.test(entry) && entry !== compiled) await rm(path.join(paths.host, entry), { force: true }).catch(() => { });
  }
  invalidateExtensionHostCache({ localAppData, hostName, reg });
  invalidateInstalledBrowsersCache();
  return {
    ...setup,
    program,
    registrations,
    ...(usedNodePolicyFallback ? { fallbackMode: 'node-policy-blocked', fallbackToNodeHost: true } : {}),
  };
}

const defaultExecFile = execFile;

export function buildNativeHostProbeCommand() {
  return [
    'try { $start = New-Object System.Diagnostics.ProcessStartInfo',
    "$start.FileName = $env:WCU_BROWSER_HOST_PROBE; $start.Arguments = '--probe'; $start.UseShellExecute = $false; $start.CreateNoWindow = $true; $start.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden;",
    '$process = [Diagnostics.Process]::Start($start)',
    'if ($null -eq $process) { exit 1 }',
    'if (-not $process.WaitForExit(3000)) { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue; exit 1 }',
    'if ($process.ExitCode -ne 0) { exit 1 } }',
    'catch { $wrote = $false; for ($err = $_.Exception; $null -ne $err; $err = $err.InnerException) {',
    'if ($err -is [ComponentModel.Win32Exception]) { Write-Output $err.NativeErrorCode; $wrote = $true; break } }',
    'if (-not $wrote) { exit 1 } }',
  ].join('\n');
}

export async function probeNativeHost(target, { execFile = defaultExecFile } = {}) {
  let failure = null;
  for (const waitMs of [0, 150, 300]) {
    if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
    failure = await new Promise(resolve => execFile(target, ['--probe'], { windowsHide: true, timeout: 5000 }, error => resolve(error)))
      .catch(error => error);
    if (!failure) return null;
    if (!['EBUSY', 'ETXTBSY', 'EPERM', 'EACCES'].includes(failure.code)) break;
  }
  // Node can report process creation denials as UNKNOWN. Only classify a policy
  // block once Windows itself has returned a corresponding native error.
  if (failure.killed || typeof failure.code === 'number') return 'launch-failed';
  const powershell = powershellExe();
  const command = buildNativeHostProbeCommand();
  const result = await new Promise(resolve => execFile(powershell, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command], {
    env: { ...process.env, WCU_BROWSER_HOST_PROBE: target }, windowsHide: true, timeout: 5000,
  }, (error, stdout) => resolve({ error, stdout: typeof stdout === 'string' ? stdout.trim() : '' })));
  if (result.error) return 'launch-failed';
  if (result.stdout === '') return null;
  const code = Number(result.stdout);
  return [577, 1260, 4551].includes(code) ? 'policy-blocked' : 'launch-failed';
}

// The compiler of the .NET Framework that every Windows 10 and 11 carries.
export function cscPath(env = process.env) {
  const windows = env.WINDIR || env.SystemRoot || 'C:\\Windows';
  return ['Framework64', 'Framework'].map(dir => path.join(windows, 'Microsoft.NET', dir, 'v4.0.30319', 'csc.exe')).find(file => existsSync(file)) ?? null;
}
// csc reads a path with forward slashes as options, so both are made absolute
// Windows paths first.
export async function compileWithCsc(source, output) {
  const csc = cscPath();
  if (!csc) throw new Error('csc.exe not found');
  source = path.win32.resolve(source); output = path.win32.resolve(output);
  const res = await new Promise(resolve => execFile(csc, ['/nologo', '/codepage:65001', '/target:winexe', '/optimize+', `/out:${output}`, '/r:System.Web.Extensions.dll', source],
    { windowsHide: true, timeout: 60000, encoding: 'buffer' }, (error, stdout) => resolve({ error, stdout })));
  if (res.error) {
    const decoded = res.stdout?.length ? decodeRegOutput(res.stdout, await detectOemCodePage()) : '';
    throw new Error(String(decoded || res.error.message).trim().slice(0, 500));
  }
}

async function nativeHostSourceHash(pluginRoot) {
  try {
    const source = path.join(pluginRoot, 'extension-host', 'browser-host.cs');
    return createHash('sha256').update(await readFile(source)).digest('hex').slice(0, 12);
  } catch {
    return null;
  }
}

function isPolicyBlockedError(error) {
  if (!error) return false;
  if (error === 'policy-blocked') return true;
  if (error?.code === 'policy-blocked' || error?.nativeHostIssue === 'policy-blocked') return true;
  const code = Number(error?.errno ?? error?.win32Error ?? error?.nativeErrorCode);
  if ([577, 1260, 4551].includes(code)) return true;
  const msg = String(error?.message ?? '');
  return /\bpolicy-blocked\b|\b4551\b|\b1260\b|\b577\b|Smart App Control|Application Control policy/i.test(msg);
}

// The C# host (extension-host/browser-host.cs) is compiled here, once per
// source: its name carries the source hash, so a browser still running an
// older one never blocks the update.
// Returns `{ program, issue }` (`program: null` keeps host.cmd; `issue: 'policy-blocked'`
// signals OS Smart App Control / WDAC policy block).
async function compileHost({ pluginRoot, folder, compile, renameFn = rename, retryDelaysMs = DEFENDER_RENAME_DELAYS_MS }) {
  try {
    const source = path.join(pluginRoot, 'extension-host', 'browser-host.cs');
    const hash = createHash('sha256').update(await readFile(source)).digest('hex').slice(0, 12);
    const name = `browser-host-${hash}.exe`, target = path.join(folder, name);
    assertNotSymlinkFile(target, name);
    if (!existsSync(target)) {
      const staging = path.join(folder, `browser-host-${hash}.${process.pid}.tmp.exe`);
      try {
        await compile(source, staging);
        assertNotSymlinkFile(target, name);
        await renameWithDefenderRetry(staging, target, { renameFn, delaysMs: retryDelaysMs });
      }
      finally { await rm(staging, { force: true }).catch(() => { }); }
    }
    return { program: name, issue: null };
  } catch (error) {
    if (error?.code === 'ELOOP' || error?.code === 'EISDIR') throw error;
    if (isPolicyBlockedError(error)) return { program: null, issue: 'policy-blocked' };
    return { program: null, issue: null };
  }
}

// Shared registrations TTL cache + in-flight Promise coalescing keyed per `reg`
// runner and `(hostDir, hostName)`. Eliminates duplicate `reg.exe` sweeps when
// settings-page `/api/browser-extension` and `/api/doctor` probe concurrently.
const REGISTRATIONS_TTL_MS = 60000;
const registrationsCacheByReg = new WeakMap();

function registrationsCacheKey(paths, hostName) {
  return `${path.resolve(paths.host).toLowerCase()}|${hostName}`;
}

function getRegCacheMap(reg) {
  let map = registrationsCacheByReg.get(reg);
  if (!map) {
    map = new Map();
    registrationsCacheByReg.set(reg, map);
  }
  return map;
}

export function invalidateExtensionHostCache({ localAppData, hostName = HOST_NAME, reg } = {}) {
  const paths = extensionPaths(localAppData);
  const key = registrationsCacheKey(paths, hostName);
  const runners = reg && reg !== runReg ? [reg, runReg] : [runReg];
  for (const runner of runners) {
    const map = registrationsCacheByReg.get(runner);
    const entry = map?.get(key);
    if (entry) {
      entry.generation += 1;
      entry.value = null;
      entry.expiresAt = 0;
      entry.inFlight = null;
    }
  }
}

async function queryRegistrationsCached({ reg, paths, hostName, manifest, firefoxManifest, fresh = false }) {
  const map = getRegCacheMap(reg);
  const key = registrationsCacheKey(paths, hostName);
  let entry = map.get(key);
  if (!entry) {
    entry = { generation: 0, value: null, expiresAt: 0, inFlight: null };
    map.set(key, entry);
    if (map.size > 16) map.delete(map.keys().next().value);
  }
  const now = Date.now();
  if (!fresh && entry.value && entry.expiresAt > now) {
    return { ...entry.value };
  }
  if (!fresh && entry.inFlight) {
    return { ...(await entry.inFlight) };
  }
  const gen = entry.generation;
  const fxManifest = firefoxManifest ?? path.join(paths.host, `${hostName}.firefox.json`);
  const pending = mapRegistryKeys(
    Object.keys(REGISTRY_ROOTS),
    hostName,
    browser => (browser === 'firefox' ? fxManifest : manifest),
    async (key, targetManifest) => await registered(reg, key, targetManifest) === targetManifest,
  );
  entry.inFlight = pending;
  try {
    const resolved = await pending;
    if (entry.generation === gen) {
      entry.value = resolved;
      entry.expiresAt = Date.now() + REGISTRATIONS_TTL_MS;
    }
    return { ...resolved };
  } finally {
    if (entry.inFlight === pending) entry.inFlight = null;
  }
}

// What the settings page shows: which browsers can start the host, and where
// the extension folder is. Reads only.
// `registrations` given: reuse them instead of asking the registry again.
export async function extensionHostState({ localAppData, hostName = HOST_NAME, reg = runReg, registrations, fresh = false } = {}) {
  const paths = extensionPaths(localAppData);
  const manifest = path.join(paths.host, `${hostName}.json`);
  const firefoxManifest = path.join(paths.host, `${hostName}.firefox.json`);
  registrations ??= await queryRegistrationsCached({ reg, paths, hostName, manifest, firefoxManifest, fresh });
  let seen = {}; try { seen = JSON.parse(await readFile(paths.seenFile, 'utf8')); } catch { }
  const firefoxExtensionVersion = await manifestVersion(paths.firefoxExtension);
  return {
    extension: paths.installFolder,
    extensionVersion: await manifestVersion(paths.extension),
    ...(firefoxExtensionVersion ? { firefoxExtension: paths.firefoxInstallFolder, firefoxExtensionVersion } : {}),
    registrations,
    seen,
  };
}

// Where each browser keeps its profiles, under LOCALAPPDATA.
export const USER_DATA_DIRS = { chrome: 'Google/Chrome/User Data', edge: 'Microsoft/Edge/User Data', brave: 'BraveSoftware/Brave-Browser/User Data', chromium: 'Chromium/User Data' };

// Whether the extension is installed and switched on in a browser, read from
// each profile's own records the way Codex's checker does: Secure Preferences,
// then Preferences, extensions.settings[id]. state 0 or any disable reason
// means switched off (Edge's prompt to turn off developer-mode extensions does
// that); an unpacked install counts while its folder exists, a store install
// by a version folder under Extensions\<id>. Only these fields are kept, and a
// file is read again only after it changes. Reads only.
const profileRecords = new Map();
async function extensionRecords(file, ids) {
  let info;
  try { info = await stat(file); } catch { return new Map(); }
  const key = ids.join(), cached = profileRecords.get(file);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size && cached.key === key) return cached.records;
  const records = new Map();
  try {
    const settings = JSON.parse(await readFile(file, 'utf8'))?.extensions?.settings ?? {};
    for (const id of ids) {
      const entry = settings[id];
      if (!entry || typeof entry !== 'object') continue;
      const reasons = entry.disable_reasons;
      records.set(id, { path: typeof entry.path === 'string' ? entry.path : null,
        disabled: entry.state === 0 || (Array.isArray(reasons) ? reasons.length > 0 : typeof reasons === 'number' && reasons !== 0) });
    }
  } catch { /* The browser may be rewriting its preferences. */ }
  profileRecords.set(file, { mtimeMs: info.mtimeMs, size: info.size, key, records });
  if (profileRecords.size > 64) profileRecords.delete(profileRecords.keys().next().value);
  return records;
}
async function firefoxExtensionRecords(file, ids) {
  let info;
  try { info = await stat(file); } catch { return []; }
  const key = 'fx:' + ids.join(), cached = profileRecords.get(file);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size && cached.key === key) return cached.records;
  const wanted = new Set(ids);
  const matches = [];
  try {
    const addons = JSON.parse(await readFile(file, 'utf8'))?.addons;
    if (Array.isArray(addons)) {
      for (const addon of addons) {
        if (!addon || typeof addon !== 'object' || !wanted.has(addon.id)) continue;
        const enabled = addon.active === true && !addon.userDisabled && !addon.appDisabled;
        matches.push({ id: addon.id, enabled });
      }
    }
  } catch { /* Firefox may be updating extensions.json. */ }
  profileRecords.set(file, { mtimeMs: info.mtimeMs, size: info.size, key, records: matches });
  if (profileRecords.size > 64) profileRecords.delete(profileRecords.keys().next().value);
  return matches;
}

export async function extensionInProfiles(browser, { localAppData = defaultLocalAppData(), appData = defaultAppData(), ids = extensionIds(), firefoxIds = [FIREFOX_EXTENSION_ID], extraUserDataDirs = [], includeDefault = true } = {}) {
  const none = { profiles: 0, installed: false, enabled: false };
  if (browser === 'firefox') {
    const roots = [];
    const seenRoots = new Set();
    const addRoot = (dir) => {
      if (typeof dir !== 'string' || !dir.trim()) return;
      const norm = path.resolve(dir).toLowerCase();
      if (seenRoots.has(norm)) return;
      seenRoots.add(norm);
      roots.push(dir);
    };
    if (includeDefault && appData) addRoot(path.join(appData, 'Mozilla', 'Firefox', 'Profiles'));
    if (Array.isArray(extraUserDataDirs)) {
      for (const extra of extraUserDataDirs) addRoot(extra);
    }
    const result = { ...none };
    for (const root of roots) {
      let entries;
      try { entries = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory()); }
      catch { continue; }
      for (const entry of entries) {
        const extFile = path.join(root, entry.name, 'extensions.json');
        if (!existsSync(extFile)) continue;
        result.profiles++;
        const matches = await firefoxExtensionRecords(extFile, firefoxIds);
        for (const match of matches) {
          result.installed = true;
          if (match.enabled) result.enabled = true;
        }
      }
    }
    return result;
  }
  if (!USER_DATA_DIRS[browser]) return none;
  const roots = [];
  const seenRoots = new Set();
  const addRoot = (dir) => {
    if (typeof dir !== 'string' || !dir.trim()) return;
    const norm = path.resolve(dir).toLowerCase();
    if (seenRoots.has(norm)) return;
    seenRoots.add(norm);
    roots.push(dir);
  };
  if (includeDefault) addRoot(path.join(localAppData, USER_DATA_DIRS[browser]));
  if (Array.isArray(extraUserDataDirs)) {
    for (const extra of extraUserDataDirs) addRoot(extra);
  }
  const result = { ...none };
  for (const root of roots) {
    let names;
    try { names = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory() && (entry.name === 'Default' || /^Profile \d+$/.test(entry.name))).map(entry => entry.name); }
    catch { continue; }
    for (const name of names) {
      const dir = path.join(root, name);
      if (!existsSync(path.join(dir, 'Preferences'))) continue;
      result.profiles++;
      const [plain, secure] = await Promise.all(['Preferences', 'Secure Preferences'].map(file => extensionRecords(path.join(dir, file), ids)));
      // Secure Preferences wins per ID. An old development copy can coexist with a store installation.
      for (const [id, record] of new Map([...plain, ...secure])) {
        const unpacked = Boolean(record.path) && path.isAbsolute(record.path) && existsSync(record.path);
        const packed = (await readdir(path.join(dir, 'Extensions', id), { withFileTypes: true }).catch(() => [])).some(entry => entry.isDirectory());
        if (!unpacked && !packed) continue;
        result.installed = true;
        if (!record.disabled) result.enabled = true;
      }
    }
  }
  return result;
}

// The settings page's card. GET: whether this DSH sets the extension up, the
// folder to load, and per browser whether it is installed, registered,
// connected now (the server's state file) or was connected before. POST:
// register the host now, for a browser installed since DSH started.
export const BROWSER_EXTENSION_ROUTE = '/dsh-computer-use-win/api/browser-extension';
// Browsers open their extensions page only from the address bar, never from
// a command line or a link, so the page shows this address to paste.
export const EXTENSION_PAGES = { edge: 'edge://extensions', chrome: 'chrome://extensions', brave: 'brave://extensions', chromium: 'chrome://extensions', firefox: 'about:addons' };
// Always surface these three primary browsers in a fixed order, even when not
// installed locally; secondary browsers (brave, chromium) append only if present.
const PINNED_EXTENSION_BROWSERS = Object.freeze(['edge', 'chrome', 'firefox']);

// The page asks every few seconds while it waits for the extension; the
// registrations change only through setup, so extensionHostState shares a 60s
// TTL + in-flight coalesced registry cache across callers and bypasses it on POST.
export function createBrowserExtensionHandler({ allowed = () => false, stateFile, setup = async () => { }, localAppData, appData, hostName = HOST_NAME, reg = runReg, browsers = () => installedBrowsers(),
  launchableBrowsers = browsers,
  customBrowsers = null,
  extraUserDataDirs = () => [],
  stores = EXTENSION_STORES, openStore = openBrowserStore, profiles = browser => extensionInProfiles(browser, { localAppData, ...(appData !== undefined ? { appData } : {}), ids: extensionIds(stores), extraUserDataDirs: extraUserDataDirs(browser) }),
  getSetupResult = () => null, inWsl = IN_WSL } = {}) {
  return async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    const { trustedRequest } = await import('./diagnostics.mjs');
    if (!trustedRequest(request)) return send(403, { ok: false });
    if (!['GET', 'POST'].includes(request.method)) return send(405, { ok: false });
    const profileFolder = process.env.WCU_BROWSER_PROFILE || path.join(extensionPaths(localAppData).base, 'agent-browser');
    if (inWsl) return send(200, { ok: true, available: false, profileFolder, browsers: [], reason: 'wsl', mode: 'wsl_boundary' });
    if (!allowed()) return send(200, { ok: true, available: false, profileFolder, browsers: [] });
    const query = new URL(request.url ?? BROWSER_EXTENSION_ROUTE, 'http://localhost').searchParams;
    const hl = STORE_LOCALES.has(query.get('hl')) ? query.get('hl') : undefined;
    const openIn = query.get('openStore');
    if (openIn !== null) {
      if (request.method !== 'POST') return send(405, { ok: false });
      // Never spawn user-configured arbitrary browserPath executables; only
      // standard install roots reported by launchableBrowsers may open the store.
      const rawOpenLaunchable = await Promise.resolve(launchableBrowsers());
      const openLaunchable = Array.isArray(rawOpenLaunchable) ? rawOpenLaunchable : [];
      const store = openLaunchable.includes(openIn) ? storeFor(openIn, stores, hl) : null;
      if (!store) return send(404, { ok: false });
      try {
        const ready = await setup();
        if (ready?.nativeHostIssue) return send(503, { ok: false, nativeHostIssue: ready.nativeHostIssue });
        if (ready?.registrations?.[openIn] === false || ready?.registrations?.[openIn] === 'failed') return send(503, { ok: false });
        await openStore(openIn, store.url);
        return send(200, { ok: true });
      } catch {
        return send(503, { ok: false });
      }
    }
    let setupError = null, result;
    if (request.method === 'POST') {
      invalidateInstalledBrowsersCache();
      try { result = await setup(); } catch (error) { setupError = makeRedactor()(String(error?.message ?? error)).slice(0, 300); }
    }
    const nativeHostIssue = (result ?? await getSetupResult())?.nativeHostIssue;
    const state = await extensionHostState({ localAppData, hostName, reg, fresh: request.method === 'POST' });
    let live = [];
    try {
      const parsed = JSON.parse(await readFile(stateFile, 'utf8'));
      live = Array.isArray(parsed?.browsers) ? parsed.browsers : [];
    } catch { }
    const rawInstalled = await Promise.resolve(browsers());
    const installed = Array.isArray(rawInstalled) ? rawInstalled : [];
    const rawLaunchable = await Promise.resolve(launchableBrowsers());
    const launchable = Array.isArray(rawLaunchable) ? rawLaunchable : [];
    const rawCustom = typeof customBrowsers === 'function' ? await Promise.resolve(customBrowsers()) : customBrowsers;
    const customSet = Array.isArray(rawCustom) ? new Set(rawCustom) : null;
    const seenMap = state.seen && typeof state.seen === 'object' ? state.seen : {};
    const seenIds = Object.entries(seenMap).filter(([, entry]) => Boolean(entry)).map(([id]) => id);
    const liveIds = live.map(item => item?.app).filter(Boolean);
    const presentIds = new Set([...installed, ...seenIds, ...liveIds]);
    const ids = [...new Set([...PINNED_EXTENSION_BROWSERS, ...presentIds])].filter(id => EXTENSION_PAGES[id]);
    // inProfile: what the browser's own profiles say (installed, switched
    // on), so a closed browser and a switched-off extension read differently.
    // Skip profile disk scans for pinned browsers that are neither installed,
    // previously seen, nor currently connected.
    const inProfiles = Object.fromEntries(await Promise.all(ids.map(async id => [
      id,
      presentIds.has(id) ? await Promise.resolve().then(() => profiles(id)).catch(() => null) : null,
    ])));
    return send(200, { ok: true, available: true, profileFolder, folder: state.extension, extensionVersion: state.extensionVersion,
      ...(state.firefoxExtension ? { firefoxFolder: state.firefoxExtension, firefoxExtensionVersion: state.firefoxExtensionVersion } : {}),
      ...(setupError ? { setupError } : {}), ...(nativeHostIssue ? { nativeHostIssue } : {}),
      browsers: ids.map(id => {
        const connected = live.find(item => item?.app === id), seen = seenMap[id] ?? null;
        const store = storeFor(id, stores, hl);
        const altStore = id === 'edge' && store?.name === 'edge' ? storeFor('chrome', stores, hl) : null;
        const isInstalled = installed.includes(id);
        const isPresent = presentIds.has(id);
        const canOpenStore = Boolean(store && isInstalled && launchable.includes(id));
        const customPath = isInstalled && !launchable.includes(id) && (customSet ? customSet.has(id) : true);
        return { id, installed: isInstalled, registered: isPresent ? Boolean(state.registrations?.[id]) : false, connected: Boolean(connected),
          ...(live.some(item => item?.app === id && item.updatePending === true) ? { updatePending: true } : {}),
          product: connected?.product ?? seen?.product ?? null, seenAt: seen?.at ?? null, page: EXTENSION_PAGES[id],
          ...(id === 'firefox' && state.firefoxExtension ? { folder: state.firefoxExtension } : {}),
          inProfile: inProfiles[id] ? { installed: inProfiles[id].installed, enabled: inProfiles[id].enabled } : null,
          store: store?.url ?? null, canOpenStore, ...(customPath ? { customPath: true } : {}),
          ...(altStore ? { altStore: altStore.url } : {}), ...(id === 'edge' && store?.name === 'chrome' ? { otherStore: true } : {}) };
      }) });
  };
}

export async function uninstallExtensionHost({ localAppData, hostName = HOST_NAME, browsers = Object.keys(REGISTRY_ROOTS), reg = runReg } = {}) {
  const paths = extensionPaths(localAppData);
  const manifest = path.join(paths.host, `${hostName}.json`);
  const firefoxManifest = path.join(paths.host, `${hostName}.firefox.json`);
  if (browsers.length > 0) {
    // Clear dsh-plugin's persisted install stamp before mutating registry keys
    // so partial uninstalls (or missing/external keys) never leave a stale cache.
    await rm(path.join(paths.host, 'host-install-stamp.json'), { force: true });
  }
  // Only a registration that points at our manifest is ours to remove.
  const removed = await mapRegistryKeys(
    browsers,
    hostName,
    browser => (browser === 'firefox' ? firefoxManifest : manifest),
    async (key, targetManifest) => (
      await registered(reg, key, targetManifest) === targetManifest
        ? (await reg('delete', key, '/f')).status === 0
        : false
    ),
  );
  // A host a browser still runs keeps its program until that browser lets go.
  const removingAll = Object.values(REGISTRY_ROOTS).every(root => browsers.some(b => REGISTRY_ROOTS[b] === root));
  if (removingAll) {
    await rm(paths.host, { recursive: true, force: true, maxRetries: 2 }).catch(() => { });
  }
  invalidateExtensionHostCache({ localAppData, hostName, reg });
  invalidateInstalledBrowsersCache();
  return removed;
}
