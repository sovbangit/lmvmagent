#!/usr/bin/env node
// Cross-platform dispatcher for clang setup.
//   node scripts/setup-clang.mjs            -> fatal on failure (manual runs)
//   node scripts/setup-clang.mjs --soft     -> warn only (postinstall hook)
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const soft = process.argv.includes('--soft');
const isWin = process.platform === 'win32';

const [cmd, args] = isWin
  ? ['pwsh', ['-NoProfile', '-File', join(here, 'setup-clang.ps1')]]
  : ['bash', [join(here, 'setup-clang.sh')]];

try {
  execFileSync(cmd, args, { stdio: 'inherit' });
} catch (err) {
  const msg = `clang setup did not complete: ${err.message}`;
  if (soft) {
    console.warn(`\x1b[33m[setup-clang] ${msg} (skipping; run "npm run setup:clang" later)\x1b[0m`);
    process.exit(0); // never break npm install
  }
  console.error(`\x1b[31m[setup-clang] ${msg}\x1b[0m`);
  process.exit(1);
}
