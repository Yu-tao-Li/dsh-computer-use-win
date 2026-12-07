import { readFileSync } from 'node:fs';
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
