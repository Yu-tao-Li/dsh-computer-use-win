import { cp } from 'node:fs/promises';
import path from 'node:path';

// The MCP server imports page operations from its sibling extension directory.
// Keep the installed directory layout in isolated server fixtures.
export async function copyExtensionFixture(packageRoot) {
  for (const directory of ['extension', 'extension-host']) {
    await cp(new URL('../' + directory, import.meta.url), path.join(packageRoot, directory), {
      recursive: true,
      filter: source => !/^(?:FILE_(?:LOG\.md|INDEX\.json|HISTORY\.jsonl)|\.file-log\.lock)$/.test(path.basename(source)),
    });
  }
}

// Mock only desktop actions. A dedicated Edge still needs the packaged
// token check, including on runners with no UAC split token.
export const mockUiaEntry = `param([switch]$Persistent, [switch]$EdgePipe)
if ($EdgePipe) {
  $entry = ([Uri]'${new URL('../scripts/windows-uia.ps1', import.meta.url).href.replaceAll("'", "''")}').LocalPath
  & $entry -EdgePipe
  exit $LASTEXITCODE
}`;
