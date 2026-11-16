/** Exit codes used by the CLI and by generated shims. */
export const EXIT = {
  ok: 0,
  warnings: 1,
  failure: 1,
  usage: 2,
  problems: 2,
  unknownProfile: 64,
  toolNotInProfile: 65,
  missingFolder: 66,
  blocked: 77,
  notExecutable: 126,
  notFound: 127,
} as const;

/** An error with a stable code, an exit status and an optional hint for the user. */
export class AgentenvError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly hint: string | undefined;

  constructor(code: string, message: string, opts: { exitCode?: number; hint?: string } = {}) {
    super(message);
    this.name = 'AgentenvError';
    this.code = code;
    this.exitCode = opts.exitCode ?? EXIT.failure;
    this.hint = opts.hint;
  }
}

export interface Warning {
  code: string;
  message: string;
}

export function isAgentenvError(e: unknown): e is AgentenvError {
  return e instanceof AgentenvError;
}
