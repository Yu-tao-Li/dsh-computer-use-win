#!/usr/bin/env node
import { runCli } from '../harness/install-harness.mjs';

try {
  process.exitCode = await runCli(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`${err?.message ?? err}\n`);
  process.exitCode = 1;
}
