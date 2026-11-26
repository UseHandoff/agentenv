/**
 * The old `config.json` format's names, kept in the library for anyone reading an old setup. Your setup is the folder
 * layout (`loadSetup` and the library's writes); an old `config.json` setup is read as it is and moves to folders at its
 * first change.
 */
export {
  CONFIG_FILE,
  CONFIG_VERSION,
  configPath,
  emptyConfig,
  isKnownProfile,
  own,
  parseConfig,
  profileNames,
  profileOf,
  serializeConfig,
  type Config,
  type ProfileConfig,
  type Settings,
  type ToolConfig,
} from './legacy.ts';
export { ensureRoot, realRoot, rootFrom } from './store.ts';
