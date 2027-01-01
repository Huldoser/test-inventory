export { explainFile, formatExplanation } from './explain.ts';
export type { ExplainOptions, FileExplanation, RunnerSelection } from './explain.ts';
export { scan } from './scan.ts';
export { discoverRunners, scanWorkspace } from './workspace.ts';
export {
  auditWorkspace,
  buildAuditReport,
  evaluateAuditFailOn,
  evaluateDiffFailOn,
  formatAuditText,
  parseDiffFailOn,
} from './audit.ts';
export type {
  AuditFailCategory,
  AuditFixedWaits,
  AuditReport,
  AuditTestFinding,
  AuditUncollectedFile,
  DiffFailCategory,
} from './audit.ts';
export { diffFindings } from './diff-findings.ts';
export type { DiffFinding, DiffFindingCategory, DiffFindingsOptions } from './diff-findings.ts';
export { DEFAULT_HOOK_FAIL_ON, initHooks } from './hooks.ts';
export type { HookFileUpdate, HookTarget, InitHooksOptions, InitHooksResult } from './hooks.ts';
export { diffInventories, diffWorkspace } from './diff.ts';
export { diffGit, diffWorkspaceGit } from './git-diff.ts';
export type { GitDiffOptions, GitDiffResult, WorkspaceGitDiffOptions, WorkspaceGitDiffResult } from './git-diff.ts';
export { formatDiffMarkdown } from './diff-markdown.ts';
export { formatSarif, formatDiffSarif } from './sarif.ts';
export type { SarifLevel, SarifLocation, SarifLog, SarifResult, SarifRule } from './sarif.ts';
export type {
  ChangeKind,
  CloneGroup,
  GuardrailChange,
  GuardrailKind,
  InventoryDiff,
  MatchMethod,
  TestChange,
  WorkspaceDiff,
} from './diff.ts';
export { scanSource } from './scan-source.ts';
export { filterInventory, pickTestFields } from './filter.ts';
export type { InventoryFilter, PickedInventory, PickedWorkspaceInventory } from './filter.ts';
export { runCommands } from './run-commands.ts';
export type { PackageManager, RunCommand, RunCommandsOptions } from './run-commands.ts';
export type {
  CommentsMode,
  DiscoverRunnersOptions,
  ScanOptions,
  ScanSourceOptions,
  WorkspaceScanOptions,
} from './options.ts';
export type {
  Annotation,
  ConfigRecord,
  DeclaredAt,
  Diagnostic,
  DiagnosticCode,
  DiagnosticLevel,
  FileRecord,
  FixedWaits,
  SharedHookWait,
  RecordingSetting,
  RecordingSettings,
  Framework,
  HookCounts,
  Inventory,
  InventoryLine,
  MetaValue,
  ProjectRecord,
  SettingSource,
  StateSource,
  Step,
  SuiteRecord,
  Summary,
  TestRecord,
  TestState,
  Tool,
  WorkspaceInventory,
} from './types.ts';
