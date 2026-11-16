// Marks the built CLI as executable (npm does this on install; this helps local runs).
import { chmodSync } from 'node:fs';

if (process.platform !== 'win32') chmodSync(new URL('../dist/cli.js', import.meta.url), 0o755);
