/**
 * Every credential-like variable name found in the tested tool versions, and what agentenv does
 * with it. `test/unit.test.ts` checks src/tools.ts against this list; with AGENTENV_REAL_TOOLS=1,
 * `test/real-tools.test.ts` extracts the names from your installed binaries and fails on any name
 * that isn't reviewed here (a new version added one).
 */
export interface Reviewed {
  version: string;
  /** Matches the names worth reviewing in the binary's strings. */
  candidate: RegExp;
  /** Finds names in the binary (some binaries pack strings without separators). */
  extract: RegExp;
  /** Removed for profiles that sign in with an account: must equal ToolDef.credentialEnv. */
  removed: string[];
  /** Kept but reported: must equal ToolDef.flaggedEnv. */
  flagged: string[];
  /** Reviewed and left alone, with the reason. */
  ignored: Record<string, string>;
}

export const REVIEWED: Record<'claude' | 'codex', Reviewed> = {
  claude: {
    version: '2.1.325',
    candidate:
      /(?:API_KEY|AUTH_TOKEN|OAUTH_TOKEN|_TOKEN|TOKEN_FILE|FILE_DESCRIPTOR|FEDERATION_RULE_ID|IDENTITY_TOKEN|ORGANIZATION_ID|_PROFILE|BASE_URL|CUSTOM_HEADERS|CREDS_FILE|AUTH_ENV_VAR|MANAGED_BY_HOST)$|^CLAUDE_CODE_USE_[A-Z_]+$|^AWS_BEARER_TOKEN_/,
    extract: /\b(?:ANTHROPIC|CLAUDE_CODE|AWS_BEARER_TOKEN)_[A-Z0-9_]*[A-Z0-9]\b/g,
    removed: [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
      'AWS_BEARER_TOKEN_BEDROCK',
      'ANTHROPIC_FOUNDRY_API_KEY',
      'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
      'ANTHROPIC_AWS_API_KEY',
      'CLAUDE_CODE_GATEWAY_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
      'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
      'CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR',
      'ANTHROPIC_PROFILE',
      'ANTHROPIC_FEDERATION_RULE_ID',
      'ANTHROPIC_ORGANIZATION_ID',
      'ANTHROPIC_IDENTITY_TOKEN',
      'ANTHROPIC_IDENTITY_TOKEN_FILE',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
      'CLAUDE_CODE_USE_ANTHROPIC_AWS',
      'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
      'CLAUDE_CODE_USE_MANTLE',
      'CLAUDE_CODE_USE_GATEWAY',
    ],
    flagged: [
      'ANTHROPIC_BASE_URL',
      'CLAUDE_CODE_API_BASE_URL',
      'ANTHROPIC_CUSTOM_HEADERS',
      'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
      'CLAUDE_CODE_HOST_AUTH_ENV_VAR',
      'CLAUDE_CODE_HOST_CREDS_FILE',
    ],
    ignored: {
      ANTHROPIC_AWS_BASE_URL: 'endpoint of a cloud provider; only used when its CLAUDE_CODE_USE_* is set (removed)',
      ANTHROPIC_BEDROCK_BASE_URL: 'same',
      ANTHROPIC_BEDROCK_MANTLE_BASE_URL: 'same',
      ANTHROPIC_FOUNDRY_BASE_URL: 'same',
      ANTHROPIC_GOOGLE_CLOUD_BASE_URL: 'same',
      ANTHROPIC_VERTEX_BASE_URL: 'same',
      CLAUDE_CODE_ARTIFACTS_API_BASE_URL: 'artifact feature endpoints, not the sign-in',
      CLAUDE_CODE_ARTIFACTS_API_TOKEN: 'same',
      CLAUDE_CODE_ARTIFACT_ASSET_BASE_URL: 'same',
      CLAUDE_CODE_ARTIFACT_LIVE_BASE_URL: 'same',
      CLAUDE_CODE_ARTIFACT_SYNC_BASE_URL: 'same',
      CLAUDE_CODE_ARTIFACT_VIEWER_BASE_URL: 'same',
      CLAUDE_CODE_GB_BASE_URL: 'feature-flag service',
      CLAUDE_CODE_HFI_BEARER_TOKEN: 'internal feedback tooling',
      CLAUDE_CODE_MCP_SERVE_AUTH_TOKEN: 'protects `claude mcp serve`, not a sign-in',
      CLAUDE_CODE_MEMORY_API_BASE_URL: 'memory feature endpoint',
      CLAUDE_CODE_MEMORY_API_TOKEN: 'same',
      CLAUDE_CODE_MESSAGING_TOKEN: 'set by the cloud runtime for remote sessions',
      CLAUDE_CODE_SESSIONS_OAUTH_TOKEN: 'same',
      CLAUDE_CODE_SESSION_ACCESS_TOKEN: 'same',
      CLAUDE_CODE_SLACK_TAG_TOKEN: 'Slack integration',
      CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR: 'set by code-review runners for remote sessions',
      CLAUDE_CODE_USE_COWORK_PLUGINS: 'a feature switch, not a provider',
      CLAUDE_CODE_USE_NATIVE_FILE_SEARCH: 'same',
      CLAUDE_CODE_USE_POWERSHELL_TOOL: 'same',
    },
  },
  codex: {
    version: '0.169.0',
    candidate: /(?:API_KEY|ACCESS_TOKEN|_TOKEN|TOKEN_FILE|FEDERATION_RULE_ID|IDENTITY_CONTEXT|BASE_URL)$/,
    // Codex packs its strings back to back: stop a name where the next OPENAI_/CODEX_ name starts.
    extract: /(?:OPENAI|CODEX)_[A-Z0-9_]*?[A-Z0-9](?=OPENAI_|CODEX_|NODE_|AWS_|[^A-Z0-9_]|$)/g,
    removed: [
      'CODEX_API_KEY',
      'CODEX_ACCESS_TOKEN',
      'OPENAI_API_KEY',
      'OPENAI_FEDERATION_RULE_ID',
      'OPENAI_IDENTITY_TOKEN_FILE',
      'OPENAI_WORKLOAD_IDENTITY_CONTEXT',
    ],
    flagged: ['OPENAI_BASE_URL', 'CODEX_AUTHAPI_BASE_URL'],
    ignored: {
      CODEX_GITHUB_PERSONAL_ACCESS_TOKEN: 'GitHub access for a Codex feature, not the Codex sign-in',
      CODEX_AGENT_IDENTITY_AUTHAPI_BASE_URL: 'agent-identity sign-in, which needs CODEX_ACCESS_TOKEN (removed)',
      CODEX_AGENT_IDENTITY_JWKS_BASE_URL: 'same',
      CODEX_APP_SERVER_CHATGPT_BASE_URL: 'connector directory endpoint',
      CODEX_CLOUD_TASKS_BASE_URL: 'cloud tasks endpoint',
      CODEX_OSS_BASE_URL: 'local open-source model server',
      CODEX_CONNECTORS_TOKEN: 'connector (MCP) credentials, not the Codex sign-in',
      CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN: 'exec-server transport',
      CODEX_GUARDIAN_DECISIONS_API_KEY: 'a separate Codex feature',
    },
  },
};
