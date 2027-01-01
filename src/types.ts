/**
 * @asType integer
 * @minimum 0
 */
type Count = number;

/**
 * @asType integer
 * @minimum 1
 */
type Position = number;

/** @pattern ^[0-9a-f]{16}$ */
type Hash = string;

/** @inline */
export type Framework =
  'playwright' | 'vitest' | 'jest' | 'mocha' | 'jasmine' | 'cypress' | 'webdriverio' | 'node' | 'bun';

/**
 * The state the runner applies to a test, after describes and file-level calls are taken into account. `notLoaded`:
 * the runner refuses to load the file, so none of its tests run.
 *
 * @inline
 */
export type TestState = 'active' | 'skip' | 'fixme' | 'todo' | 'expectedToFail' | 'notLoaded';

/**
 * Where a test's state is set: on the test, on a describe around it, at file level, or by a Vitest tag the config
 * defines.
 *
 * @inline
 */
export type StateSource = 'test' | 'suite' | 'file' | 'config';

/**
 * Where a test's run setting comes from: the test, a describe around it, the file, or the config its file uses.
 *
 * @inline
 */
export type SettingSource = 'test' | 'suite' | 'file' | 'config';

/**
 * `error`: tests may be missing from the output. `warning`: a value is missing or approximate.
 *
 * @inline
 */
export type DiagnosticLevel = 'error' | 'warning';

export type DiagnosticCode =
  | 'unresolved-test-import'
  | 'parse-error'
  | 'read-error'
  | 'framework-mismatch'
  | 'unresolved-tag'
  | 'unresolved-annotation'
  | 'unresolved-cases'
  | 'unresolved-iterator'
  | 'cases-not-expanded'
  | 'test-in-loop'
  | 'dynamic-title'
  | 'duplicate-title'
  | 'duplicate-id'
  | 'internal-error'
  | 'invalid-hook'
  | 'invalid-chain'
  | 'skip-without-body'
  | 'test-without-body'
  | 'describe-not-called'
  | 'async-describe'
  | 'describe-throws'
  | 'nested-test'
  | 'tag-without-at'
  | 'removed-api'
  | 'invalid-fixture-argument'
  | 'only-in-skipped-describe'
  | 'config-may-change-state'
  | 'undefined-tag'
  | 'symlink-ignored'
  | 'invalid-import'
  | 'globals-not-enabled'
  | 'unknown-framework-version'
  | 'unsupported-framework-version'
  | 'local-test-object'
  | 'state-in-helper'
  | 'unresolved-option'
  | 'dynamic-reason'
  | 'no-files-matched'
  | 'unsupported-file'
  | 'approximate-framework-version'
  | 'test-in-function'
  | 'empty-title'
  | 'bench-outside-benchmark-file'
  | 'config-value-unknown'
  | 'file-not-run'
  | 'forbidden-only'
  | 'dependency-not-followed';

export type MetaValue = string | number | boolean | null | MetaValue[] | { [key: string]: MetaValue };

/** The output of one scan. */
export interface Inventory {
  /** Version of this format. It changes only when a key is removed, renamed or changes meaning. */
  schemaVersion: 1;
  tool: Tool;
  /** The framework the scan was run for. */
  framework: Framework;
  /** Read from the project, or given with `--framework-version`; null when unknown. */
  frameworkVersion: string | null;
  summary: Summary;
  /** The configs the scanned files use, sorted by path. */
  configs: ConfigRecord[];
  /** One per scanned file, in the order the files were scanned. */
  files: FileRecord[];
  suites: SuiteRecord[];
  tests: TestRecord[];
  diagnostics: Diagnostic[];
}

/** The output of a multi-runner workspace scan (`scanWorkspace()` / `--all`). */
export interface WorkspaceInventory {
  /** Version of this format. It changes only when a key is removed, renamed or changes meaning. */
  schemaVersion: 1;
  tool: Tool;
  /** The runners scanned, in order. */
  frameworks: Framework[];
  /** Combined counts across every scanned runner. */
  summary: Summary;
  /** One complete inventory per scanned runner, in `frameworks` order. */
  inventories: Inventory[];
}

/**
 * One line of the JSON Lines output (`--format jsonl`): the inventory with each record on its own line, marked by
 * `type`. The `inventory` line comes first, then the configs, files, suites, tests and diagnostics in the order of the
 * JSON output, and the `summary` line last.
 */
export type InventoryLine =
  | ({ type: 'inventory' } & Pick<Inventory, 'schemaVersion' | 'tool' | 'framework' | 'frameworkVersion'>)
  | ({ type: 'config' } & ConfigRecord)
  | ({ type: 'file' } & FileRecord)
  | ({ type: 'suite' } & SuiteRecord)
  | ({ type: 'test' } & TestRecord)
  | ({ type: 'diagnostic' } & Diagnostic)
  | ({ type: 'summary' } & Summary);

/** @inline */
export interface Tool {
  name: 'test-inventory';
  /** Version of test-inventory that produced the output. */
  version: string;
}

/** Counts over the whole scan. Each test count uses the same definition as the matching test key. */
export interface Summary {
  /** Test files scanned. */
  fileCount: Count;
  suiteCount: Count;
  testCount: Count;
  activeCount: Count;
  skipCount: Count;
  fixmeCount: Count;
  todoCount: Count;
  expectedToFailCount: Count;
  notLoadedCount: Count;
  onlyCount: Count;
  conditionalCount: Count;
  parallelCount: Count;
  serialCount: Count;
  parameterizedCount: Count;
  inLoopCount: Count;
  inConditionCount: Count;
  inFunctionCount: Count;
  typeTestCount: Count;
  benchmarkCount: Count;
  diagnosticCount: Count;
  /** Tests per tag. */
  tagCounts: Record<string, Count>;
  /** Tests per annotation type. */
  annotationCounts: Record<string, Count>;
}

/**
 * A runner's config that scanned files use. For Playwright and Vitest, the outermost config at or above the file that
 * runs it, up to the root, else the nearest; for Jest, the one at the root and the projects it names; for the other
 * runners, the one config they read for the whole run. Read as code, never run.
 */
export interface ConfigRecord {
  /** Path from the project root, with `/` separators. */
  relativeFilePath: string;
  /** Files the config takes settings from through imports, such as a shared base config, in the order read. */
  extends: string[];
  /**
   * The projects the config runs tests in: Playwright's `projects`, or one for a config without them; Vitest's, with
   * each browser instance as one; Cypress's testing types, `e2e` and `component`; one for the other runners. Null when
   * the scan can't work them out.
   */
  projects: ProjectRecord[] | null;
}

/** @inline */
export interface ProjectRecord {
  /** Configured Playwright recording options after project overrides; null when none are set. */
  recording: RecordingSettings | null;
  /** As the runner names it: `''` for a project without a name. */
  name: string;
  /**
   * The folder the project's test files are found in, from the project root: Playwright's `testDir`, Vitest's `dir`,
   * Jest's `rootDir`, Jasmine's `spec_dir`, Bun's `[test] root`; for the other runners, the config's folder.
   */
  testDir: string;
  /** Playwright's projects that run before this one; `[]` for Vitest. */
  dependencies: string[];
}

export interface RecordingSetting {
  /** The configured string or options object; null when the expression could not be resolved. */
  value: MetaValue;
  /** Source of an unresolved setting, shortened when long. */
  source: string | null;
}

export interface RecordingSettings {
  trace: RecordingSetting | null;
  video: RecordingSetting | null;
  screenshot: RecordingSetting | null;
}

export interface FixedWaits {
  /** Resolved milliseconds in the body and per-test hooks, including calls to project helpers. */
  perTestMs: number;
  /** Resolved milliseconds in enclosing beforeAll, afterAll and aroundAll hooks, shared across tests. */
  sharedHookMs: number;
  /** At least one per-test wait has an unresolved or missing duration. Shared hooks report their own dynamic waits. */
  hasNonLiteral: boolean;
  /** A wait occurs under a branch or loop, possibly in a helper called there. */
  hasVariableCount: boolean;
  /** Recursion or the helper traversal budget prevented following a call. */
  traversalLimited: boolean;
}

/** One shared hook with a fixed wait, at its declaration rather than at each child test. */
export interface SharedHookWait {
  framework: Framework;
  id: Hash;
  relativeFilePath: string;
  lineStart: Position;
  fullName: string;
  detail: string;
  ms: number;
  hasNonLiteral: boolean;
}

/** A scanned file, also one that has no tests or could not be read. */
export interface FileRecord {
  /** Path from the project root, with `/` separators. */
  relativeFilePath: string;
  fileName: string;
  /**
   * The config the file uses, from the project root: the outermost config at or above it that runs it, as the runner
   * started at the root would, else the nearest. Null when there is none.
   */
  config: string | null;
  /** Hooks at the top level of the file, which run around every test in it. */
  hooks: HookCounts;
  /** File and suite hooks, each counted once. Null for older saved scans. */
  sharedHookWaits: SharedHookWait[] | null;
  suiteCount: Count;
  testCount: Count;
}

/**
 * How many hooks of each kind are registered, including by helper functions called there.
 *
 * @inline
 */
export interface HookCounts {
  beforeAll: Count;
  beforeEach: Count;
  afterEach: Count;
  afterAll: Count;
  /** Vitest only. */
  aroundEach: Count;
  /** Vitest only. */
  aroundAll: Count;
}

/** A describe block, with what is written on the describe itself. Inherited values are on the tests. */
export interface SuiteRecord {
  id: Hash;
  /** The describe around this one; null at the top level. */
  parentId: Hash | null;
  /**
   * Hash of the describe's own code (hooks, `test.use()`, `describe.configure()`, helpers), ignoring whitespace,
   * comments, and nested tests and describes; null when nothing is left.
   */
  bodyHash: Hash | null;
  /** Path from the project root, with `/` separators. */
  relativeFilePath: string;
  fileName: string;
  lineStart: Position;
  lineEnd: Position;
  /** In UTF-16 code units. */
  columnStart: Position;
  /** In UTF-16 code units. */
  columnEnd: Position;
  /**
   * Where a helper imported from another file writes the describe; the record's location is then the
   * call that registers it. Null for code written in the scanned file.
   */
  declaredAt: DeclaredAt | null;
  /** As the runner shows it, tags included. */
  title: string;
  /** `title` with `@tag` words removed and spaces tidied. */
  titleWithoutTags: string;
  /** The title could not be resolved to a fixed string, so `title` holds its source text. */
  hasDynamicTitle: boolean;
  /** Titles of the describes around this one and of this one, outermost first. */
  path: string[];
  isSkipped: boolean;
  /** Playwright only. */
  isFixme: boolean;
  /** Vitest only. */
  isTodo: boolean;
  /** Tests in the describe are expected to fail, as with `test.fail()` in its body. Playwright only. */
  isExpectedToFail: boolean;
  isOnly: boolean;
  /** The state applies only when a condition holds. */
  isConditional: boolean;
  /** Source text of the condition, shortened when long; null when unconditional. */
  condition: string | null;
  reason: string | null;
  /** The reason could not be worked out to a string, so `reason` holds its source text. */
  hasDynamicReason: boolean;
  isParallel: boolean;
  /** Playwright only. */
  isSerial: boolean;
  /** Vitest only. */
  isShuffled: boolean;
  /** Declared with `.each` or `.for`. */
  isParameterized: boolean;
  /**
   * With `expandCases`, which case of its table or pass of its loop the describe is, from 0, as Vitest's `%#` counts;
   * null without `expandCases`, or when the describe isn't one of several.
   */
  caseIndex: Count | null;
  tags: string[];
  annotations: Annotation[];
  /** Playwright only. */
  locks: string[];
  /** Vitest only; literal values only. */
  meta: Record<string, MetaValue> | null;
  /** Hooks registered directly in the describe. */
  hooks: HookCounts;
  /** In milliseconds; null when nothing here sets it. */
  timeout: Count | null;
  /** Playwright `test.slow()` written in the describe, which triples the timeout of its tests. */
  isSlow: boolean;
  /** Source text of the `test.slow()` condition; null when unconditional or not slow. */
  slowCondition: string | null;
  retries: Count | null;
  /**
   * Milliseconds between retries: Vitest's from the `retry` object (4.1), Jest's from `waitBeforeRetry` of
   * `jest.retryTimes()` (30.0); null otherwise.
   */
  retryDelay: Count | null;
  /**
   * Source text of a retry condition: Vitest's `retry` object `condition` (4.1), or Playwright's `retries` rule
   * `condition`s (1.66).
   */
  retryCondition: string | null;
  /** Vitest only: how many times the runner runs each test again after the first run. */
  repeats: Count | null;
}

/** A test, with the effective values the runner applies, including those inherited from its describes. */
export interface TestRecord {
  /** Fixed-wait and sleep call-site totals across the test body, hooks and project helpers; null for older saved scans. */
  fixedWaits: FixedWaits | null;
  /** Derived from the file path, the describe titles, the title and its position among tests with the same title. */
  id: Hash;
  /**
   * Hash of the test body, ignoring whitespace and comments: the test function, one passed by name, or the one a wrapper
   * call receives; null when the test has none of these.
   */
  bodyHash: Hash | null;
  /**
   * Hash of everything the test runs in the project: its call, the hooks, options and code of the file and of every
   * describe around it, and the functions, classes, constants and modules these use, followed through imports. Ignores
   * whitespace and comments. Installed packages are not in it.
   */
  dependencyHash: Hash;
  /** The files that went into `dependencyHash`, the test's own included, sorted, with `/` separators. */
  dependencies: string[];
  /** Something the test reaches couldn't be followed, so a change there doesn't change `dependencyHash`. */
  hasUnfollowedDependencies: boolean;
  /** Root-relative Vite module patterns, grouped by call. Within each group a leading ! excludes matching paths. */
  dependencyGlobs: string[][];
  /**
   * Where the test reaches what couldn't be followed: the file and line of each place, as `support/venues.ts:2`, sorted;
   * empty when `hasUnfollowedDependencies` is false. A `dependency-not-followed` warning at the place says what it is.
   */
  unfollowedDependencies: string[];
  /** The nearest describe; null outside any describe. */
  suiteId: Hash | null;
  /**
   * The test whose body declares this one as a subtest, which `node:test` runs while it runs that test; null for every
   * other test.
   */
  parentTestId: Hash | null;
  /** Titles of the describes around the test, and of the tests a subtest is declared in, outermost first. */
  suitePath: string[];
  /** Path from the project root, with `/` separators. */
  relativeFilePath: string;
  fileName: string;
  lineStart: Position;
  lineEnd: Position;
  /** In UTF-16 code units. */
  columnStart: Position;
  /** In UTF-16 code units. */
  columnEnd: Position;
  /**
   * Where a helper imported from another file writes the test; the record's location is then the
   * call that registers it. Null for code written in the scanned file.
   */
  declaredAt: DeclaredAt | null;
  /** As the runner shows it, tags included. */
  title: string;
  /** `title` with `@tag` words removed and spaces tidied. */
  titleWithoutTags: string;
  /** The title could not be resolved to a fixed string, so `title` holds its source text. */
  hasDynamicTitle: boolean;
  /** `suitePath` and `title` joined with " > ". */
  fullName: string;
  /** Declared in a Vitest type test file (`*.test-d.ts`, `*.spec-d.ts`). */
  isTypeTest: boolean;
  state: TestState;
  /** True only for state active; false does not establish that the test never executes. */
  isActive: boolean;
  isSkipped: boolean;
  isFixme: boolean;
  isTodo: boolean;
  isExpectedToFail: boolean;
  /** The runner did not load this test, possibly because its describe failed; a diagnostic at `stateLine` says why. */
  isNotLoaded: boolean;
  /** The test is selected by a `.only`, following the runner's focus rules. */
  isOnly: boolean;
  /** The state applies only when a condition holds, as with `test.skip(condition)` or `skipIf`. */
  isConditional: boolean;
  /** Source text of the condition, shortened when long; null when unconditional. */
  condition: string | null;
  reason: string | null;
  /** The reason could not be worked out to a string, so `reason` holds its source text. */
  hasDynamicReason: boolean;
  /** null for active tests. */
  stateSource: StateSource | null;
  /** The line that sets the state; null for active tests. */
  stateLine: Position | null;
  /** Both `isParallel` and `isSerial` false means the framework's default mode. */
  isParallel: boolean;
  isSerial: boolean;
  /** From the test and every describe around it, outermost first, without duplicates. */
  tags: string[];
  annotations: Annotation[];
  /** Comment lines directly above the test. By default only filled for tests that are not active. */
  comments: string[];
  /** From the test, its describes and the `test.describe.configure()` calls around it. Playwright only. */
  locks: string[];
  /** Merged from the describes and the test. Vitest only; literal values only. */
  meta: Record<string, MetaValue> | null;
  /** Every hook that runs around the test: those of the file and of each describe around it. */
  hooks: HookCounts;
  /**
   * In milliseconds: the last `test.setTimeout()` in the body or a `beforeEach`, otherwise the nearest describe or file
   * that sets one, otherwise the config. Null when none sets it, so the runner's default applies.
   */
  timeout: Count | null;
  /** Playwright `test.slow()` applies: the runner triples the timeout. */
  isSlow: boolean;
  /** Source text of the condition of the `test.slow()` that applies; null when unconditional or not slow. */
  slowCondition: string | null;
  /** Effective retry count from the test, suite, file or config; null when absent or unknown. See retriesSource. */
  retries: Count | null;
  /**
   * Milliseconds between retries: Vitest's from the `retry` object (4.1), Jest's from `waitBeforeRetry` of
   * `jest.retryTimes()` (30.0); null otherwise.
   */
  retryDelay: Count | null;
  /**
   * Source text of a retry condition: Vitest's `retry` object `condition` (4.1), or Playwright's `retries` rule
   * `condition`s (1.66).
   */
  retryCondition: string | null;
  /**
   * How many times the runner runs the test again after the first run: Vitest's or Bun's `repeats`, or Playwright's
   * `repeatEach` from the config less one.
   */
  repeats: Count | null;
  /**
   * Where `timeout` comes from; null when nothing sets it. A null `timeout` from the config means the config sets it, but
   * its projects set different values or the value depends on a condition, as in `process.env.CI ? 2 : 0`.
   */
  timeoutSource: SettingSource | null;
  /** Where `retries`, `retryDelay` and `retryCondition` come from, read as `timeoutSource` is. */
  retriesSource: SettingSource | null;
  /** Where `repeats` comes from, read as `timeoutSource` is. */
  repeatsSource: SettingSource | null;
  /**
   * The config's source text for `timeout` when the config sets it under a condition, as in
   * `process.env.CI ? 60_000 : 30_000`, shortened when long; null otherwise.
   */
  timeoutConfigText: string | null;
  /** The config's source text for `retries`, read as `timeoutConfigText` is. */
  retriesConfigText: string | null;
  /** The config's source text for `repeats`, Playwright's `repeatEach`, read as `timeoutConfigText` is. */
  repeatsConfigText: string | null;
  /**
   * Names the test function takes from its context, then those of the `beforeEach`, `afterEach` and `aroundEach` hooks
   * around it, once each. Vitest's own context keys, such as `expect` and `task`, are left out.
   */
  fixtures: string[];
  /** True for a recognized assertion call in the body, false for an inspected body free of calls, null when unknown. */
  hasAssertionCall: boolean | null;
  /** Recognized assertion calls written in the body: `expect()`, `assert`, Chai `assert.*` and Cypress `.should()`. */
  assertionCount: Count;
  /** Non-vacuous recognized assertions that check only presence, truthiness or broad type, such as `toBeDefined()`. */
  weakAssertionCount: Count;
  /** Recognized assertions that always pass regardless of runtime behavior, such as `expect(true).toBe(true)` or `expect(x).toBe(x)`. */
  vacuousAssertionCount: Count;
  /** Recognized async assertions called as bare statements without `await`, `return` or promise handling. */
  unawaitedAssertionCount: Count;
  /**
   * Recognized assertions that can't fail the test: after a `return` or `throw`, in a branch such as `if (false)`, or
   * in a `try` whose `catch` ignores the error. A `try` in a loop isn't counted, as that is how a retry is written.
   */
  ineffectiveAssertionCount: Count;
  /**
   * What the test checks, in its body and the project helpers it calls: for each assertion that isn't weak, vacuous or
   * ineffective, its matcher and a hash of its code, as `not.toBe:1f0c9a3e`. A call to a helper the scan can't follow
   * is listed when its name says it checks something, as `expectFilled():8d21b7c4`.
   */
  specificAssertions: string[];
  /** Calls of `expect()`, `expect.soft()` and `expect.poll()` written in the body, each counted once. */
  expectCount: Count;
  /** Vitest `expect.assertions(n)` in the body. */
  expectedAssertions: Count | null;
  /** Vitest `expect.hasAssertions()` in the body. */
  expectsAssertions: boolean;
  /** The test function has no statements, comments aside. */
  hasEmptyBody: boolean;
  /** Playwright `test.step()` and `test.step.skip()` calls in the body, in source order. */
  steps: Step[];
  /** Vitest 5 benchmark: in a benchmark file, or using the `bench` fixture. Plain `vitest` doesn't run it. */
  isBenchmark: boolean;
  /** Declared with `.each` or `.for`, or inside a describe declared with them, so the runner repeats it. */
  isParameterized: boolean;
  /**
   * How many times the runner repeats the test: the cases of its own table times those of each describe table and the
   * passes of each loop around it. Null when the scan can't work out a table or a loop's values, or the test is neither
   * parameterized nor in a loop.
   */
  caseCount: Count | null;
  /**
   * With `expandCases`, which case of its own table, or pass of the innermost loop around it inside its describe, the
   * test is, from 0, as Vitest's `%#` counts; null without `expandCases`, or when the test isn't one of several. The
   * case of a describe table or loop around the describe is the describe's `caseIndex`.
   */
  caseIndex: Count | null;
  /** Declared inside a loop, `forEach` or `map`. */
  isInLoop: boolean;
  /** Declared inside `if`, `?:`, `&&`, `switch` or a `catch` block. */
  isInCondition: boolean;
  /** Declared inside a plain function. */
  isInFunction: boolean;
  /**
   * Names of the projects that run the test, of the config its file uses, after each project's files and Playwright's
   * `grep` and `grepInvert`. `[]` when no project runs it; null when there is no config, or the scan can't tell.
   */
  projects: string[] | null;
}

/** @inline */
export interface Step {
  /** The title, or its source text when it can't be worked out. */
  title: string;
  hasDynamicTitle: boolean;
  lineStart: Position;
  /** 0 for a step directly in the test, 1 for a step inside it, and so on. */
  depth: Count;
  /** Declared with `test.step.skip()`. */
  isSkipped: boolean;
}

/** @inline */
export interface DeclaredAt {
  /** The helper's file, from the project root. */
  relativeFilePath: string;
  lineStart: Position;
  /** In UTF-16 code units. */
  columnStart: Position;
}

/** @inline */
export interface Annotation {
  type: string;
  description: string | null;
  lineStart: Position;
}

export interface Diagnostic {
  code: DiagnosticCode;
  level: DiagnosticLevel;
  /** One sentence describing the problem. */
  message: string;
  relativeFilePath: string;
  /** null for problems with the whole file. */
  lineStart: Position | null;
  /** null for problems with the whole file. */
  columnStart: Position | null;
  /** The affected test; null when none. */
  testId: Hash | null;
  /** Source text involved, shortened when long; null when none. */
  source: string | null;
}

/** Changes a comparison can report; one matched test can have several. */
export type ChangeKind =
  | 'added'
  | 'removed'
  | 'moved'
  | 'renamed'
  | 'bodyChanged'
  | 'dependenciesChanged'
  | 'newlySkipped'
  | 'reEnabled'
  | 'stateChanged'
  | 'tagsChanged'
  | 'assertionsWeakened'
  | 'metadataChanged';

/** The evidence that two records identify the same test; null for an addition or removal. */
export type MatchMethod = 'id' | 'bodyHash' | 'bodyHashAndFile' | 'bodyHashAndSuite' | 'bodyHashAndDependencies';

/** One addition, removal or changed test. Locations and records come from the saved scans unchanged. */
export type TestChange = {
  kinds: ChangeKind[];
  /** Changed record keys, excluding locations and ids. Hashes are included only when comparable. */
  changedFields: (keyof TestRecord)[];
} & (
  | { match: MatchMethod; before: TestRecord; after: TestRecord }
  | { match: null; before: TestRecord; after: null }
  | { match: null; before: null; after: TestRecord }
);

/** Tests with identical syntax-tree bodies, including trivial bodies; this does not prove they test the same thing. */
export interface CloneGroup {
  bodyHash: string;
  testIds: string[];
}

/** Config, script, workflow or file-exclusion guardrail weakening detected between two revisions. */
export type GuardrailKind =
  'file-excluded' | 'script-weakened' | 'coverage-lowered' | 'forbid-only-disabled' | 'workflow-weakened';

/** One config, test-script, workflow or uncollected-file guardrail finding between two revisions. */
export interface GuardrailChange {
  kind: GuardrailKind;
  relativeFilePath: string;
  lineStart: Position | null;
  message: string;
}

/** The deterministic comparison of two saved inventories. */
export interface InventoryDiff {
  schemaVersion: 1;
  tool: Tool;
  framework: Framework;
  beforeToolVersion: string;
  afterToolVersion: string;
  hashesComparable: boolean;
  /** Category counts overlap; changed counts matched tests, while unchanged counts matches with no changes. */
  summary: Record<ChangeKind | 'changed' | 'unchanged', number>;
  changes: TestChange[];
  /** Shared hooks with new or increased waits. */
  sharedHookWaits: SharedHookWait[];
  clones: { before: CloneGroup[]; after: CloneGroup[] };
  /** Config, test-script, workflow and uncollected-file guardrail changes detected between revisions. */
  guardrails: GuardrailChange[];
  warnings: string[];
}

/** The deterministic comparison of two multi-runner workspace scans. */
export interface WorkspaceDiff {
  schemaVersion: 1;
  tool: Tool;
  /** Canonical list of frameworks present in either workspace scan. */
  frameworks: Framework[];
  beforeToolVersion: string;
  afterToolVersion: string;
  hashesComparable: boolean;
  /** Combined category counts across every runner diff. */
  summary: Record<ChangeKind | 'changed' | 'unchanged', number>;
  /** One inventory diff per framework, in canonical framework order. */
  diffs: InventoryDiff[];
  /** Combined config, test-script, workflow and uncollected-file guardrail changes across the workspace. */
  guardrails: GuardrailChange[];
  warnings: string[];
}

/** Test-level finding inside an `AuditReport`. */
export interface AuditTestFinding {
  framework: Framework;
  id: Hash;
  relativeFilePath: string;
  lineStart: Position;
  fullName: string;
  detail: string | null;
}

/** Uncollected candidate test file on disk discovered during an audit. */
export interface AuditUncollectedFile {
  relativeFilePath: string;
}

/** Summary of fixed-wait / hardcoded sleep calls across a workspace audit. */
export interface AuditFixedWaits {
  testCount: Count;
  totalPerTestMs: number;
  totalSharedHookMs: number;
  sharedHooks: AuditTestFinding[];
  tests: AuditTestFinding[];
}

/** Output of `auditWorkspace()`: zero-execution health scorecard across all detected runners and candidate test files. */
export interface AuditReport {
  schemaVersion: 1;
  tool: Tool;
  frameworks: Framework[];
  summary: Summary;
  findings: {
    uncollectedFiles: AuditUncollectedFile[];
    /** Test files the scan can't tell about, as their package has a config whose test files it could not work out. */
    unknownFiles: AuditUncollectedFile[];
    focusedTests: AuditTestFinding[];
    unawaitedAssertions: AuditTestFinding[];
    vacuousAssertions: AuditTestFinding[];
    ineffectiveAssertions: AuditTestFinding[];
    emptyTests: AuditTestFinding[];
    assertionlessTests: AuditTestFinding[];
    skippedWithoutReason: AuditTestFinding[];
    skippedTests: AuditTestFinding[];
    fixedWaits: AuditFixedWaits;
    scanErrors: Diagnostic[];
  };
}
