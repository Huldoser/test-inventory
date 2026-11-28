import type { CallExpression, Expression, Node } from 'oxc-parser';
import type { FunctionNode } from './ast.ts';
import type { Scope } from './extract.ts';
import type { Annotation, DiagnosticCode, DiagnosticLevel, HookCounts, MetaValue } from './types.ts';
import type { IteratorSpread, Resolved, Value } from './values.ts';
import type { VitestConcurrency } from './vitest-concurrency.ts';

export type State = 'skip' | 'fixme' | 'todo' | 'expectedToFail';

/** The Vitest options that set a test's state. */
export type StateOption = 'skip' | 'only' | 'todo' | 'fails';

export type Mode = 'parallel' | 'serial' | 'default';

/** A state set by a declaration, a describe or a call such as `test.skip(condition)`. */
export interface StateSetting {
  state: State;
  /** Source text of the condition; null when the state always applies. */
  condition: string | null;
  reason: string | null;
  /** The reason could not be worked out to a string, so `reason` holds its source text. */
  hasDynamicReason: boolean;
  /** The line in the file that sets the state; null for a state from the config. */
  line: number | null;
  /**
   * Set by code in a test or hook body, which runs only when the test does: a state set while the file loads, on the
   * test or a describe around it, keeps the test from getting there.
   */
  afterLoad?: boolean;
}

export interface Span {
  start: number;
  end: number;
}

/** A diagnostic found while reading a file, before test ids exist. */
export interface Problem {
  code: DiagnosticCode;
  /** Where the problem is; null for problems with the whole file. */
  node: Span | null;
  message: string;
  source: string | null;
  /** A level other than the code's usual one, as for a duplicate title, which Playwright rejects and Vitest allows. */
  level?: DiagnosticLevel;
  /** Raised by code in a test, hook or helper body, which runs after the file is loaded and so can't stop it loading. */
  afterLoad?: boolean;
  /** The runner still runs the tests the file declared before the call that stops it loading, as WebdriverIO's Mocha. */
  keepsEarlierTests?: boolean;
  /** The describe whose callback encountered the refusal, when its failure is contained by the runner. */
  scope?: Scope;
}

export interface Title {
  text: string;
  withoutTags: string;
  isDynamic: boolean;
}

/** Values written on a test or describe itself. */
export interface Details {
  tags: string[];
  annotations: Annotation[];
  locks: string[];
  meta: Record<string, MetaValue> | null;
  run: RunSettings;
}

/** Run settings written in one place; a key that is missing is not set there. */
export interface RunSettings {
  timeout?: number;
  /**
   * A retry setting replaces the whole `retry` of the describes around, delay and condition included; null when it is
   * set to a value the runner can't use.
   */
  retry?: { count: number; delay: number | null; condition: string | null } | null;
  repeats?: number;
  /** Playwright `test.slow()`: the conditions of the calls, any of which makes the test slow; null when one always does. */
  slow?: { conditions: string[] | null };
}

interface Declaration {
  title: Title | null;
  states: StateSetting[];
  isOnly: boolean;
  mode: Mode | null;
  vitestConcurrency?: VitestConcurrency;
  /** A Vitest suite's inherited skip, and the declaration's states if a config tag clears it. */
  skipPassedDown?: { line: number; withoutSkip: StateSetting[] };
  /** Vitest: a suite's todo option merged into the test's options, independent of a nested suite's mode. */
  todoPassedDown?: number;
  details: Details;
  fn: FunctionNode | null;
  /**
   * The function whose code is hashed: `fn`, a function declared in the file and passed by name, or the one function a
   * wrapper call receives, as in `test('fills an order', withBroker(async () => {}))`.
   */
  hashed: FunctionNode | null;
  isParameterized: boolean;
  /** Number of cases of `.each` or `.for` when the table is written out; null otherwise. */
  caseCount: number | null;
  /** The cases of `.each` or `.for` when the scan can work out every value in them; null otherwise. */
  cases: TableCase[] | null;
  problems: Problem[];
}

/** One case of a `.each` or `.for` table: the title the runner gives it, and the arguments its callback gets. */
export interface TableCase {
  /** Null for an unsupported value, or a reason when the runner's config prevents expansion. */
  title: string | null | { reason: string };
  args: Value[];
}

export interface TestDeclaration extends Declaration {
  kind: 'test';
  title: Title;
  /** Framework-specific names through which the test body can change its own state, such as Vitest's `context.skip`. */
  testContext: unknown;
  /** Names the test function takes from its context, without the framework's own keys. */
  fixtures: string[];
  /** The test function takes its fixtures whole, or keeps the rest of them, so it may use any. */
  takesAllFixtures: boolean;
  /** Uses Vitest 5's `bench` fixture. */
  usesBench: boolean;
  /** Vitest: the state options the test sets itself, to `false` too, which replace those of its tags. */
  ownStateOptions?: StateOption[];
  /** Vitest: a suite's only option takes priority over skip and todo unless a tag clears the inherited focus. */
  inheritsOnly?: boolean;
  /** Line of the test's fails flag, including when skip or todo would otherwise hide it. */
  failsLine?: number;
  /** Vitest: line of the inherited fails option, before the test's tags are resolved. */
  failsPassedDown?: number;
}

export interface SuiteDeclaration extends Declaration {
  kind: 'describe';
  /** Jasmine adds the suite before it checks for children. Since 4.5 a failure leaves it current. */
  emptySuiteError?: { problem: Problem; keepsScope: boolean };
  isShuffled: boolean;
  /** What the describe passes down to the calls inside it, such as Vitest's `skip` option; null for nothing. */
  passesDown: unknown;
}

export interface Condition {
  /** `always` and `never` are conditions that could be worked out from the file. */
  applies: 'always' | 'never' | 'sometimes';
  text: string | null;
}

export type ApiCall =
  | TestDeclaration
  | SuiteDeclaration
  | {
      kind: 'modifier';
      state: State;
      condition: Condition;
      reason: string | null;
      hasDynamicReason: boolean;
      problems: Problem[];
    }
  /** `test.describe.configure()`: a mode, locks (Playwright 1.64), a timeout and retries. */
  | { kind: 'configure'; mode: Mode | null; locks: string[]; run: RunSettings; problems: Problem[] }
  /** Playwright `test.setTimeout()` or `test.slow()`, which apply where they are called. */
  | {
      kind: 'run';
      settings: RunSettings;
      /** Source text of the first argument. */ argument: string | null;
      problems: Problem[];
      /** Jest's `jest.retryTimes()`, which applies to every test of the file; a later call replaces it. */
      fileWide?: boolean;
    }
  | {
      kind: 'hook';
      name: keyof HookCounts;
      fn: FunctionNode | null;
      testContext: unknown;
      fixtures: string[];
      takesAllFixtures: boolean;
    }
  /** Playwright `test.step()` or `test.step.skip()`. */
  | { kind: 'step'; title: Title; isSkipped: boolean; fn: FunctionNode | null }
  | { kind: 'annotations'; items: Annotation[]; problems: Problem[] }
  /**
   * A call the runner refuses. When it is shaped like a declaration, as `describe.sequential('title', fn)` is in Vitest
   * 5, `declaration` is what it would declare, so that its tests are listed as not loaded rather than missing.
   */
  | { kind: 'invalid'; problem: Problem; declaration?: TestDeclaration | SuiteDeclaration }
  | { kind: 'other' };

export interface CallContext {
  /** The call runs inside a try block or helper whose registration error may be caught by user code. */
  handlesRegistrationError?: boolean;
  scopes: readonly Node[];
  /** The test context of the test or hook whose body the call is in, as the framework returned it. */
  testContext: unknown;
  inTest: boolean;
  /** Inside a test or hook body, where calls don't declare tests. */
  inBody: boolean;
  /**
   * What the describe the call is registered in passes down, as the framework returned it: the describe around a
   * helper's call, not where the helper is written. Null outside any describe.
   */
  passedDown: unknown;
  /**
   * What a function declared in the file, or imported from a local module, returns, for a call on its result such as
   * `conditionalTest({ min: 22 })('title', fn)`; null when the name is not a function the scan can find.
   */
  returnsOf(name: string, scopes: readonly Node[]): Returns | null;
}

/** The values a function returns, read by the adapter of the file that writes the function. */
export interface Returns {
  adapter: Adapter;
  /** Each value with the scopes around it; null when the function may return no value, or returns a promise. */
  values: { expression: Expression; scopes: readonly Node[] }[] | null;
  /** What the functions the values call return, looked up in the file that writes the function. */
  returnsOf: CallContext['returnsOf'];
}

/** A module read to see whether it exports a custom `test` object. */
export interface ModuleSource {
  code: string;
  /** The file's bytes when it isn't UTF-8 text, such as an image. */
  bytes?: Uint8Array;
  relativeFilePath: string;
  /** Reads the modules this module imports in turn. */
  readModule: ModuleReader;
}

/** Reads the module an import refers to, or says why it can't, as in "could not be read". */
export type ModuleReader = (specifier: string) => ModuleSource | { reason: string };

export interface Adapter {
  /** Problems found in imports, reported once per file. */
  problems: Problem[];
  /** Tags that apply to every test in the file. */
  fileTags: string[];
  /** Where each of `fileTags` is written. */
  fileTagSpans: Span[];
  usesGlobals: boolean;
  /** Whether a test declared in a test's body is a subtest the runner runs as the test does, as in `node:test`. */
  nestsTests?: boolean;
  /** A suite callback catches registration errors and preserves the children registered before them. */
  catchesSuiteErrors?: boolean;
  /** Read the values supplied by a spread operand during registration. */
  registrationSpread?(operand: Expression, scopes: readonly Node[]): IteratorSpread;
  /** Resolve a value computed during registration, including a local helper return. */
  registrationValue?(operand: Expression, scopes: readonly Node[]): Resolved;
  /** How a synchronous registration block completes, when the runner and local helpers determine its path. */
  registrationExit?(
    block: Extract<Node, { type: 'BlockStatement' }>,
    scopes: readonly Node[],
  ): 'next' | 'return' | 'throw' | 'unknown';
  /** Custom registration methods assigned to this runner function in the file. */
  methodsOf?(object: Expression, scopes: readonly Node[]): Map<string, FunctionNode> | null;
  classify(call: CallExpression, context: CallContext): ApiCall | null;
  /**
   * The test or describe function a value holds, in the adapter's own terms, as `it.skip` in `return it.skip`; null
   * when it holds none. A function the value calls is followed to what it returns through `returnsOf`.
   */
  testFunction(expression: Expression, scopes: readonly Node[], returnsOf: CallContext['returnsOf']): unknown;
}
