import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';

import { AgentenvError, EXIT } from './errors.ts';

const MAGIC = [
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0xfe, 0xed, 0xfa, 0xce], // Mach-O
  [0xfe, 0xed, 0xfa, 0xcf],
  [0xce, 0xfa, 0xed, 0xfe],
  [0xcf, 0xfa, 0xed, 0xfe],
  [0xca, 0xfe, 0xba, 0xbe], // Mach-O universal
  [0xbe, 0xba, 0xfe, 0xca],
];

/**
 * Checks that `file` can be exec'd: an absolute path to a regular, executable file that is either a
 * native binary or a script with a working `#!` line. Every check runs before the process is
 * replaced, because a failed execve can't be caught on Node 24.
 */
export async function checkRunnable(file: string): Promise<void> {
  if (!path.isAbsolute(file)) throw new AgentenvError('not-absolute', `not an absolute path: ${file}`);
  const st = await fs.stat(file).catch(() => undefined);
  if (!st) throw new AgentenvError('not-found', `${file}: not found`, { exitCode: EXIT.notFound });
  if (!st.isFile()) throw new AgentenvError('not-a-file', `${file}: not a file`, { exitCode: EXIT.notExecutable });
  if (process.platform === 'win32') return;
  try {
    await fs.access(file, constants.X_OK);
  } catch {
    throw new AgentenvError('not-executable', `${file}: not executable (no execute permission)`, {
      exitCode: EXIT.notExecutable,
    });
  }
  const fh = await fs.open(file, 'r');
  let head: Buffer;
  try {
    const buf = Buffer.alloc(512);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    head = buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
  if (head[0] === 0x23 && head[1] === 0x21) {
    const line = head.subarray(2).toString('utf8').split('\n')[0] ?? '';
    const interpreter = line.trim().split(/\s+/)[0] ?? '';
    if (!path.isAbsolute(interpreter)) {
      throw new AgentenvError('bad-shebang', `${file}: its #! line has no absolute interpreter path`, {
        exitCode: EXIT.notExecutable,
      });
    }
    const ist = await fs.stat(interpreter).catch(() => undefined);
    const ok =
      ist?.isFile() &&
      (await fs.access(interpreter, constants.X_OK).then(
        () => true,
        () => false,
      ));
    if (!ok) {
      throw new AgentenvError('bad-shebang', `${file}: its #! interpreter ${interpreter} was not found`, {
        exitCode: EXIT.notExecutable,
      });
    }
    return;
  }
  if (MAGIC.some((m) => m.every((b, i) => head[i] === b))) return;
  throw new AgentenvError('not-a-program', `${file}: not a program (no #! line and not a native binary)`, {
    exitCode: EXIT.notExecutable,
  });
}

function flush(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => stream.write('', () => resolve()));
}

/**
 * Replaces this process with `file` (execve) where Node supports it (22.15+, not Windows).
 * Otherwise runs it as a child with signals forwarded, and resolves with the exit code to use.
 * Call checkRunnable first.
 */
export async function replaceProcess(
  file: string,
  args: readonly string[],
  env: Record<string, string>,
): Promise<number> {
  await flush(process.stdout);
  await flush(process.stderr);
  const execve = (process as { execve?: (file: string, args: string[], env: Record<string, string>) => never }).execve;
  if (process.platform !== 'win32' && typeof execve === 'function') {
    execve.call(process, file, [file, ...args], env);
  }
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    throw new AgentenvError('unsupported', `${file}: running .cmd/.bat tools is not supported on Windows yet`);
  }
  return new Promise<number>((resolve, reject) => {
    const child = spawn(file, [...args], { stdio: 'inherit', env });
    const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];
    const forward = (sig: NodeJS.Signals) => () => {
      child.kill(sig);
    };
    const handlers = signals.map((s) => [s, forward(s)] as const);
    for (const [s, h] of handlers) process.on(s, h);
    child.on('error', (e) => {
      for (const [s, h] of handlers) process.off(s, h);
      reject(new AgentenvError('spawn-failed', `${file}: ${e.message}`, { exitCode: EXIT.notExecutable }));
    });
    child.on('exit', (code, signal) => {
      for (const [s, h] of handlers) process.off(s, h);
      if (signal) {
        // Die the same way; if that doesn't end this process, exit like a shell would (128 + signal number).
        process.kill(process.pid, signal);
        resolve(128 + (os.constants.signals[signal] ?? 0));
      } else {
        resolve(code ?? 1);
      }
    });
  });
}
