/**
 * Tool definitions. Everything about a tool is plain data, so adding Gemini CLI or Grok CLI later
 * means one more table entry (and tests), not new logic.
 */

export type ToolId = 'claude' | 'codex';

/** The Console folder's name in a profile (ANTHROPIC_CONFIG_DIR). */
export const CONSOLE_FOLDER = 'anthropic';

export interface OptionalVar {
  /** Variable to set, e.g. ANTHROPIC_CONFIG_DIR. */
  name: string;
  /** Profile subfolder it points at, e.g. "anthropic". */
  folder: string;
}

export interface ToolDef {
  id: ToolId;
  /** Human name. */
  name: string;
  /** The command looked up on PATH and shimmed. */
  bin: string;
  /** Variable that points the tool at a config folder. */
  homeVar: string;
  /** Profile subfolder for created profiles. */
  folder: string;
  /** The tool's own folder in your home (and its settings folder in a project): agentenv never writes there. */
  systemFolder: string;
  /** Files written once into newly created (never adopted) folders. `{{profile}}` is replaced. */
  seed?: Readonly<Record<string, string>>;
  optionalVars?: readonly OptionalVar[];
  /** Removed (never blanked) for profiles that sign in with an account: they would override it. */
  credentialEnv: readonly string[];
  /** Always removed for non-system profiles: they redirect account state. */
  alwaysUnset: readonly string[];
  /**
   * Not removed, but reported by `explain` and `doctor`: they change where requests (and so the
   * sign-in token) go, or hand the sign-in to a host app.
   */
  flaggedEnv: readonly string[];
  /** Keys in the tool's settings file that a one-time copy (`add --copy-from`) leaves out. */
  settingsCredentialKeys?: readonly string[];
  versionArgs: readonly string[];
  status?: { args: readonly string[]; parser: 'claude-auth-json' | 'codex-login-text' };
  login?: { args: readonly string[] };
  /** The version agentenv was tested against; doctor warns about older ones. */
  testedVersion: string;
  /** How `explain` and `remove` name the tool's Keychain entries. */
  keychain?: 'claude-sha256-8';
}

const CODEX_CONFIG_SEED = `# Written by agentenv for profile "{{profile}}". Safe to edit.
# Keep this profile's sign-in in this folder (auth.json), not in the OS keyring.
cli_auth_credentials_store = "file"
# Same for MCP sign-ins. Otherwise they sit in the OS keyring, shared by every CODEX_HOME.
mcp_oauth_credentials_store = "file"

[features]
# One self-updating Codex daemon per profile is opt-in.
daemon_auto_start = false
`;

const claude: ToolDef = {
  id: 'claude',
  name: 'Claude Code',
  bin: 'claude',
  homeVar: 'CLAUDE_CONFIG_DIR',
  folder: 'claude',
  systemFolder: '.claude',
  optionalVars: [{ name: 'ANTHROPIC_CONFIG_DIR', folder: CONSOLE_FOLDER }],
  // Checked against Claude Code 2.1.325: its own credential list, its provider table and its
  // token file-descriptor variables (test/unit.test.ts keeps the reviewed list).
  credentialEnv: [
    // Keys and tokens.
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
    'AWS_BEARER_TOKEN_BEDROCK',
    'ANTHROPIC_FOUNDRY_API_KEY',
    'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
    'ANTHROPIC_AWS_API_KEY',
    'CLAUDE_CODE_GATEWAY_TOKEN',
    // The same, handed over on a file descriptor.
    'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
    'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
    'CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR',
    // Workload identity and organization selection.
    'ANTHROPIC_PROFILE',
    'ANTHROPIC_FEDERATION_RULE_ID',
    'ANTHROPIC_ORGANIZATION_ID',
    'ANTHROPIC_IDENTITY_TOKEN',
    'ANTHROPIC_IDENTITY_TOKEN_FILE',
    // Cloud providers and gateways: each one replaces the account sign-in.
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CODE_USE_ANTHROPIC_AWS',
    'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
    'CLAUDE_CODE_USE_MANTLE',
    'CLAUDE_CODE_USE_GATEWAY',
  ],
  alwaysUnset: ['CLAUDE_SECURESTORAGE_CONFIG_DIR'],
  flaggedEnv: [
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_API_BASE_URL',
    'ANTHROPIC_CUSTOM_HEADERS',
    'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
    'CLAUDE_CODE_HOST_AUTH_ENV_VAR',
    'CLAUDE_CODE_HOST_CREDS_FILE',
  ],
  settingsCredentialKeys: [
    'apiKeyHelper',
    'awsAuthRefresh',
    'awsCredentialExport',
    'gcpAuthRefresh',
    'forceLoginMethod',
    'forceLoginOrgUUID',
    'forceLoginOrgUUIDList',
    'forceLoginGatewayUrl',
  ],
  versionArgs: ['--version'],
  status: { args: ['auth', 'status', '--json'], parser: 'claude-auth-json' },
  login: { args: ['auth', 'login'] },
  testedVersion: '2.1.325',
  keychain: 'claude-sha256-8',
};

const codex: ToolDef = {
  id: 'codex',
  name: 'Codex CLI',
  bin: 'codex',
  homeVar: 'CODEX_HOME',
  folder: 'codex',
  systemFolder: '.codex',
  seed: { 'config.toml': CODEX_CONFIG_SEED },
  // Checked against codex-cli 0.169.0.
  credentialEnv: [
    'CODEX_API_KEY',
    'CODEX_ACCESS_TOKEN',
    'OPENAI_API_KEY',
    'OPENAI_FEDERATION_RULE_ID',
    'OPENAI_IDENTITY_TOKEN_FILE',
    'OPENAI_WORKLOAD_IDENTITY_CONTEXT',
  ],
  alwaysUnset: ['CODEX_SQLITE_HOME'],
  flaggedEnv: ['OPENAI_BASE_URL', 'CODEX_AUTHAPI_BASE_URL'],
  versionArgs: ['--version'],
  status: { args: ['login', 'status'], parser: 'codex-login-text' },
  login: { args: ['login'] },
  testedVersion: '0.169.0',
};

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

export const TOOLS: Readonly<Record<ToolId, ToolDef>> = deepFreeze({ claude, codex });

export const TOOL_IDS: readonly ToolId[] = Object.freeze(['claude', 'codex'] as ToolId[]);

/** The entries a profile folder can hold: `claude`, `codex`, `anthropic`. */
export const ENTRY_FOLDERS: readonly string[] = Object.freeze([
  ...TOOL_IDS.map((id) => TOOLS[id].folder),
  CONSOLE_FOLDER,
]);

/** Credential variables per tool, for apps that run the tools themselves and keep the same strip list. */
export const CREDENTIAL_ENV: Readonly<Record<ToolId, readonly string[]>> = Object.freeze({
  claude: TOOLS.claude.credentialEnv,
  codex: TOOLS.codex.credentialEnv,
});

/** Variables agentenv leaves alone but reports, per tool (see ToolDef.flaggedEnv). */
export const FLAGGED_ENV: Readonly<Record<ToolId, readonly string[]>> = Object.freeze({
  claude: TOOLS.claude.flaggedEnv,
  codex: TOOLS.codex.flaggedEnv,
});

/** Variables that decide which account or account state a tool uses. */
export const ACCOUNT_SELECTOR_ENV: readonly string[] = Object.freeze([
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'ANTHROPIC_CONFIG_DIR',
  'ANTHROPIC_PROFILE',
  'CODEX_HOME',
  'CODEX_SQLITE_HOME',
]);

export function isToolId(value: unknown): value is ToolId {
  return typeof value === 'string' && Object.hasOwn(TOOLS, value);
}

/** The tool whose command is `bin` (e.g. "claude"), if any. */
export function toolForBin(bin: string): ToolDef | undefined {
  return TOOL_IDS.map((id) => TOOLS[id]).find((t) => t.bin === bin);
}

/** Every variable agentenv sets for a tool (its folder variable plus optional ones). */
export function managedVars(tool: ToolDef): string[] {
  return [tool.homeVar, ...(tool.optionalVars ?? []).map((v) => v.name)];
}

/** Credential variables of every tool, plus the always-removed ones (names only). */
export function allCredentialVars(): string[] {
  return [...new Set(TOOL_IDS.flatMap((id) => [...TOOLS[id].credentialEnv, ...TOOLS[id].alwaysUnset]))];
}

export function seedFiles(tool: ToolDef, profile: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [file, text] of Object.entries(tool.seed ?? {})) out[file] = text.replaceAll('{{profile}}', profile);
  return out;
}
