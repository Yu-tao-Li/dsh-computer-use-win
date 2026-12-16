// Shared .NET Framework 4.x / PowerShell 7 test helpers (keeps PS 5.1 & PS 7 parity DRY).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
export const CORE_REFERENCES_PS1 = path.join(testDir, 'core-references.ps1');

const winDir = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
export const WINDOWS_POWERSHELL_EXE = path.join(
  winDir,
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);

export function locateNetFxCsc() {
  const candidates = [
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  const found = candidates.find((p) => existsSync(p));
  assert.ok(found, `Failed to locate .NET Framework 4.x csc.exe in: ${candidates.join(', ')}`);
  return found;
}

export function psDotSourceCoreReferences() {
  return `. '${CORE_REFERENCES_PS1.replaceAll("'", "''")}'`;
}
