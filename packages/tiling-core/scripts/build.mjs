import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(packageRoot, '../..');
const checkOnly = process.argv.includes('--check');

function resolveTsc() {
  const candidates = [
    process.env.TSC_BIN,
    path.join(packageRoot, 'node_modules/.bin/tsc'),
    path.join(repoRoot, 'node_modules/.bin/tsc'),
    path.join(repoRoot, 'packages/ui/node_modules/.bin/tsc'),
    path.join(repoRoot, 'apps/desktop/node_modules/.bin/tsc'),
  ].filter((candidate) => typeof candidate === 'string' && candidate.length > 0);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'tsc';
}

const tsc = resolveTsc();
const versionResult = spawnSync(tsc, ['--version'], { encoding: 'utf8' });
const versionText = `${versionResult.stdout ?? ''} ${versionResult.stderr ?? ''}`;
const versionMatch = versionText.match(/(\d+)\.(\d+)\.(\d+)/);
const major = versionMatch ? Number(versionMatch[1]) : 0;

if (checkOnly) {
  const args = ['--noEmit', '-p', 'tsconfig.json'];
  if (major >= 6) args.push('--ignoreDeprecations', '6.0');
  const result = spawnSync(tsc, args, { cwd: packageRoot, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}

const distDir = path.join(packageRoot, 'dist');
rmSync(distDir, { recursive: true, force: true });

const args = ['-p', 'tsconfig.build.json', '--outDir', distDir];
if (major >= 6) args.push('--ignoreDeprecations', '6.0');
const result = spawnSync(tsc, args, { cwd: packageRoot, stdio: 'inherit' });
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

// tsc rewrites relative .ts imports to .js in emitted JS, but declaration
// output keeps the original .ts specifiers. Rewrite them so consumers resolve
// declarations through Node resolution the same way they resolve JS.
for (const entry of readdirSync(distDir)) {
  if (!entry.endsWith('.d.ts')) continue;
  const file = path.join(distDir, entry);
  const source = readFileSync(file, 'utf8');
  const rewritten = source.replace(/(['"])(\.\.?\/[^'"]+)\.ts(['"])/g, '$1$2.js$3');
  if (rewritten !== source) writeFileSync(file, rewritten, 'utf8');
}

// The source package is ESM (`"type": "module"`), while this dist build is
// CommonJS for Electron's main process. Mark the output directory accordingly.
writeFileSync(
  path.join(distDir, 'package.json'),
  `${JSON.stringify({ type: 'commonjs' }, null, 2)}\n`,
  'utf8',
);
