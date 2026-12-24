// Config layers: built-in defaults, ~/.claudestrator/config.yaml, <workspace>/.claudestrator/config.yaml,
// then run flags. Later layers win field by field; arrays (tools, pipeline, gates) are replaced, never merged.
// The parts live in config-*.ts; everything the rest of the engine uses is imported from here.

export type { AgentLayer, ConfigLayer, CustomScenarioLayer, Flags, GroupLayer, InstructionLayer, IntakeLayer, Layer, RepoLayer, ResolveResult } from './config-types';
export type { EntrySection } from './config-edit';
export {
  CONFIG_DIR,
  CONFIG_FILE,
  PROMPTS_DIR,
  projectConfigFile,
  userConfigFile,
} from './config-util';
export {
  BUILTIN,
  PR_REVIEW,
  builtinLayer,
  builtinAgentNames,
  builtinScenarioIds,
  builtinScenarioInfo,
} from './config-builtin';
export {
  projectSnapshotsDir,
  configSnapshotDiff,
  configSnapshots,
  restoreConfigSnapshot,
  userSnapshotsDir,
  validProjectLayer,
  agentGains,
  updateAgentConfig,
  resetAgentConfig,
  setAgentLayer,
  editYamlFile,
  editProjectConfig,
  configRelative,
  withConfigRollback,
  saveCustomScenario,
  saveGroup,
  saveInstruction,
  removeEntry,
  addAgent,
  RESERVED_SCENARIOS,
  setPipeline,
  setScenario,
  setCustomScenario,
  removeScenario,
  restoreScenario,
  setProjectValue,
  setRepo,
  createProjectConfig,
  ensureInstructionsFile,
  ensureStepInstructionsFile,
  withStepTexts,
  writeIn,
} from './config-edit';
export {
  readProjectLayer,
  loadLayerFile,
  loadLayers,
  mergeLayers,
  libraryFile,
  libraryLabel,
  isLibraryLayer,
  LIBRARY_FILE,
  LIBRARY_PREFIX,
} from './config-layers';
export {
  resolveConfig,
  loadConfig,
  protectedPaths,
  serviceWarnings,
  projectInstructionsProblem,
  withoutServiceEnv,
  layerWithoutServiceEnv,
} from './config-resolve';
export {
  pendingProjectApproval,
  approveProjectConfig,
} from './config-approval';
export type { ScenarioStepLayer } from './steps';
