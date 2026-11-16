import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Builds dist/ once, so tests that run the CLI as a process use the current source. */
export default function setup(): void {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  const r = spawnSync(process.execPath, [tsc, '-p', path.join(repo, 'tsconfig.build.json')], {
    cwd: repo,
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`build failed:\n${r.stdout}\n${r.stderr}`);
  const chmod = spawnSync(process.execPath, [path.join(repo, 'scripts', 'chmod-bin.js')], { encoding: 'utf8' });
  if (chmod.status !== 0) throw new Error(`chmod failed: ${chmod.stderr}`);
}
