#!/usr/bin/env node
// Use explicit paths so Windows and POSIX shells run the same tests.
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const srcDir = join(root, 'renderer', 'src');

const SKIP_DIRS = new Set(['node_modules', 'dist']);

function collectTestFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      out.push(...collectTestFiles(join(dir, entry.name)));
    } else if (entry.isFile() && entry.name.endsWith('.test.js')) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

const files = [...collectTestFiles(srcDir), ...collectTestFiles(join(root, 'electron'))].sort();

if (files.length === 0) {
  console.error(`No *.test.js files found under ${relative(root, srcDir)} — refusing to report a passing empty suite.`);
  process.exit(1);
}

console.log(`Running ${files.length} test file(s):`);
for (const f of files) console.log(`  ${relative(root, f)}`);

const result = spawnSync(process.execPath, ['--test', ...files], {
  cwd: root,
  stdio: 'inherit',
});

if (result.error) throw result.error;
process.exit(result.status ?? 1);
