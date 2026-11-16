/**
 * agentenv as a library (used by Handoff). Everything that touches the disk is async; nothing
 * spawns processes; nothing mutates process.env. Pass `env`/`base` and `root` explicitly to keep
 * process.env and ~/.agentenv out of it.
 */
export {
  emptyConfig,
  loadConfig,
  parseConfig,
  readConfig,
  saveConfig,
  type Config,
  type ProfileConfig,
  type Settings,
  type ToolConfig,
} from './config.js';
export { envFor, planEnv, type EnvPlan } from './env.js';
export { AgentenvError, EXIT, type Warning } from './errors.js';
export { keychainAccount, keychainNames } from './keychain.js';
export { assertProfileName, defaultRoot, isValidName, NAME_RE, SYSTEM } from './paths.js';
export { parsePin, PIN_FILE, readPin, type PinRead } from './pin.js';
export {
  adoptProfile,
  createProfile,
  removeProfile,
  renameProfile,
  type Profile,
  type ProfileChange,
} from './profiles.js';
export { describeSource, HAND_SET, isHandSet, resolveProfile, type Resolution, type Source } from './resolve.js';
export { ACCOUNT_SELECTOR_ENV, CREDENTIAL_ENV, isToolId, TOOL_IDS, TOOLS, type ToolDef, type ToolId } from './tools.js';
export type { Env } from './types.js';
export { VERSION } from './version.js';
