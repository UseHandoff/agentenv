import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { agentenvOnPath, firstFile, POSIX, sandbox, type Sandbox } from './helpers/sandbox.ts';

/**
 * The hook files on the folder layout (L34): `<root>/bin` and the shims first on PATH and moved back to the front at a
 * prompt, `agentenv shell -` (AGENTENV_PROFILE_OLD), and the shell function's word list. Interactive zsh and bash only.
 */
let sb: Sandbox;
let binDir: string;

const ZSH = await firstFile(['/bin/zsh', '/usr/bin/zsh']);
const BASH = await firstFile(['/bin/bash', '/usr/bin/bash']);

beforeAll(async () => {
  if (!POSIX) return;
  sb = await sandbox();
  binDir = await agentenvOnPath(sb);
  for (const args of [['init'], ['add', 'work'], ['add', 'personal', '--tools', 'claude']]) {
    const r = await sb.run(args);
    expect(r.code, r.stderr).toBe(0);
  }
});
afterAll(() => sb?.cleanup());

for (const [name, shellPath] of [
  ['zsh', ZSH],
  ['bash', BASH],
] as const) {
  describe.skipIf(!shellPath)(`${name} hook on the folder layout`, () => {
    const hook = () => path.join(sb.root, 'shell', `agentenv.${name}`);
    const run = (script: string[]) =>
      sb.spawn(
        shellPath ?? '',
        name === 'zsh'
          ? ['-f', '-i', '-c', script.join('\n')]
          : ['--norc', '--noprofile', '-i', '-c', script.join('\n')],
        { env: { PATH: `${binDir}:${sb.env.PATH}` } },
      );

    it('puts the shims, then <root>/bin, first on PATH, and moves them back to the front at a prompt', async () => {
      const r = await run([
        `. '${hook()}'`,
        'printf "A:%s\\n" "$PATH"',
        'PATH="/late/bin:$PATH"',
        '_agentenv_front',
        'printf "B:%s\\n" "$PATH"',
      ]);
      const a = /^A:(.*)$/m.exec(r.stdout)?.[1] ?? '';
      const b = /^B:(.*)$/m.exec(r.stdout)?.[1] ?? '';
      expect(a.startsWith(`${sb.shims}:${path.join(sb.root, 'bin')}:`)).toBe(true);
      expect(b.startsWith(`${sb.shims}:${path.join(sb.root, 'bin')}:`)).toBe(true);
      expect(b).toContain('/late/bin');
      expect(b.split(':').filter((d) => d === sb.shims)).toHaveLength(1);
    });

    it('agentenv shell - goes back to the profile before', async () => {
      const r = await run([
        `. '${hook()}'`,
        'agentenv shell work',
        'agentenv shell personal',
        'agentenv shell -',
        'printf "P:%s O:%s\\n" "$AGENTENV_PROFILE" "$AGENTENV_PROFILE_OLD"',
        'agentenv shell -',
        'printf "Q:%s\\n" "$AGENTENV_PROFILE"',
      ]);
      expect(r.stdout).toContain('P:work O:personal');
      expect(r.stdout).toContain('Q:personal');
    });
  });
}
