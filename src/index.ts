/**
 * agentenv as a library. Everything that touches the disk is async; nothing spawns processes; nothing mutates
 * process.env. Pass `env`/`base` and `root` explicitly to keep process.env and ~/.agentenv out of it.
 */
export {
  CONFIG_VERSION,
  emptyConfig,
  parseConfig,
  type ProfileConfig,
  type Settings,
  type ToolConfig,
} from './legacy.ts';
export {
  initShell,
  installCommand,
  installedVersion,
  findShellInit,
  keepsCredentials,
  linkProfile,
  listProfiles,
  loadSetup,
  migrate,
  namedBy,
  profileFor,
  removeProfile,
  removeShellInit,
  renameProfile,
  toolFolder,
  unlinkTool,
  type EntryKind,
  type MigrationReport,
  type ProfileEntry,
  type Setup,
  type ToolFolder,
} from './setup.ts';
export { isShim } from './bin.ts';
export {
  AGENTENV_CONTROL_ENV,
  AGENTENV_STATE_ENV,
  createdFolder,
  envFor,
  planEnv,
  type EnvPlan,
  type PlanOptions,
} from './env.ts';
export { BLOCK_END, BLOCK_START, shellOf, startupFileFor, type InitShell } from './shell-init.ts';
export { AgentenvError, EXIT, type Warning } from './errors.ts';
export { keychainAccount, keychainNames } from './keychain.ts';
export { assertProfileName, defaultRoot, isInside, isValidName, NAME_RE, SYSTEM, toolFolderReason } from './paths.ts';
export { pinFolder, protectedFolder, trustedPin, unpinFolder, type LocalOptions } from './local.ts';
export { parsePin, PIN_FILE, readPin, type PinRead } from './pin.ts';
export { createProfile, type ProfileChange } from './profiles.ts';
export { bakedRealPath, SHIM_MARKER } from './gen/shim.ts';
export { rehash, shimsDir, type RehashOptions, type RehashResult } from './rehash.ts';
export {
  describeSource,
  HAND_SET,
  isHandSet,
  resolveProfile,
  speaksFor,
  type Resolution,
  type Source,
} from './resolve.ts';
export {
  ACCOUNT_SELECTOR_ENV,
  CREDENTIAL_ENV,
  FLAGGED_ENV,
  isToolId,
  TOOL_IDS,
  TOOLS,
  type ToolDef,
  type ToolId,
} from './tools.ts';
export type { Env } from './types.ts';
export { VERSION } from './version.ts';
