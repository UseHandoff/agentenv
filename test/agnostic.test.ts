import fs from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { REPO } from './helpers/sandbox.ts';

/**
 * agentenv is used on its own: none of its files names an app that uses it. The only exceptions are this copy's note
 * about where it came from (UPSTREAM.md), the monorepo's tsconfig (undone on sync), the copyright holder in LICENSE and
 * package.json's author, and the addresses of the repository, its npm package, and its Homebrew tap.
 */
const ALLOWED = new Set(['UPSTREAM.md', 'tsconfig.json', 'LICENSE', 'test/agnostic.test.ts']);

async function files(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fs.readdir(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (['node_modules', 'dist', '.git'].includes(e.name)) continue;
      out.push(...(await files(dir, r)));
    } else out.push(r);
  }
  return out;
}

describe('agentenv knows no app that uses it', () => {
  it('no file names one, except the attribution and this copy’s own notes', async () => {
    const hits: string[] = [];
    for (const f of await files(REPO)) {
      if (ALLOWED.has(f)) continue;
      const text = await fs.readFile(path.join(REPO, f), 'utf8');
      const scrubbed = (f === 'package.json' ? text.replace(/"author":\s*"[^"]*"/, '') : text).replace(
        /\bUseHandoff\/(agentenv|homebrew-tap|tap)\b|\busehandoff-agentenv\b/gi, // repository, npm package, Homebrew tap
        '',
      );
      scrubbed.split('\n').forEach((line, i) => {
        if (/handoff/i.test(line)) hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 120)}`);
      });
    }
    expect(hits).toEqual([]);
  });
});
