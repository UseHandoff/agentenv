import { createHash } from 'node:crypto';
import os from 'node:os';

import { shellQuote as shq } from './text.js';

/**
 * Claude Code's macOS Keychain entry names for a config folder, computed from the folder string
 * (never read from the Keychain). Claude 2.1.325 hashes the exact CLAUDE_CONFIG_DIR text (NFC):
 * symlinks, a trailing "/" and "~" are not normalized. An unset or empty value gives the
 * unsuffixed names, which belong to your normal (`system`) login.
 */
export function keychainNames(claudeDir: string | undefined, user?: string): { services: string[]; account: string } {
  const suffix =
    claudeDir === undefined || claudeDir === ''
      ? ''
      : '-' + createHash('sha256').update(claudeDir.normalize('NFC')).digest('hex').slice(0, 8);
  return {
    services: [`Claude Code-credentials${suffix}`, `Claude Code${suffix}`],
    account: keychainAccount(user),
  };
}

/** Claude uses $USER as the Keychain account, or "claude-code-user" when it has other characters. */
export function keychainAccount(user?: string): string {
  let name = user;
  if (name === undefined) {
    try {
      name = process.env.USER || os.userInfo().username;
    } catch {
      return 'claude-code-user';
    }
  }
  return /^[a-zA-Z0-9._-]+$/.test(name) ? name : 'claude-code-user';
}

/** Shell-quoted `security delete-generic-password` commands for you to run yourself. */
export function keychainDeleteCommands(claudeDir: string, user?: string): string[] {
  const { services, account } = keychainNames(claudeDir, user);
  return services.map((s) => `security delete-generic-password -a ${shq(account)} -s ${shq(s)}`);
}
