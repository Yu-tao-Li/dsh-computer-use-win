import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

// Firefox derivatives use the same application ID even when renamed.
export function isGeckoExecutable(executable) {
  if (!executable) return false;
  for (const relative of ['application.ini', 'browser/application.ini']) {
    try {
      const ini = readFileSync(path.join(path.dirname(executable), relative), 'utf8');
      const app = /(?:^|\r?\n)\[App\]\s*\r?\n([\s\S]*?)(?=\r?\n\[|$)/i.exec(ini)?.[1] ?? '';
      if (/^ID=\{ec8030f7-c20a-464f-9b0e-13a3a9e97384\}\s*$/mi.test(app)) return true;
    } catch { }
  }
  return false;
}

// A Chromium-family browser keeps its engine in a DLL beside the program or in
// a version folder (Chrome: 131.0.6778.86\chrome.dll). Electron apps carry no
// such DLL, so they are not mistaken for a browser and never started here.
const CHROMIUM_DLLS = ['chrome.dll', 'msedge.dll', 'vivaldi.dll', 'opera_browser.dll'];
export function chromiumApplication(executable) {
  if (!executable) return null;
  const dir = path.dirname(executable);
  let names;
  try { names = readdirSync(dir); } catch { return null; }
  const name = path.basename(executable, path.extname(executable));
  if (names.some(entry => CHROMIUM_DLLS.includes(entry.toLowerCase()))) return { engine: 'chromium', name, version: null };
  for (const entry of names) {
    if (!/^\d+(?:\.\d+){3}$/.test(entry)) continue;
    try { if (readdirSync(path.join(dir, entry)).some(file => CHROMIUM_DLLS.includes(file.toLowerCase()))) return { engine: 'chromium', name, version: entry }; } catch { }
  }
  return null;
}
