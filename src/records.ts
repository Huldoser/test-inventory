import type { CallExpression, FunctionBody, Node } from 'oxc-parser';
import type { FunctionNode } from './ast.ts';
import { LEVELS, REJECTS_FILE, toDiagnostic } from './diagnostics.ts';
import {
  anySlow,
  eitherCondition,
  noHooks,
  type DeclaredAt as Written,
  type Extraction,
  type PendingSuite,
  type PendingTest,
  type Scope,
} from './extract.ts';
import { problem } from './frameworks/common.ts';
import { legacyVitestParallel, suiteConcurrency, type ConcurrencyRules } from './vitest-concurrency.ts';
import type { Dependencies } from './dependency-hash.ts';
import { hashNodes, shortHash } from './hash.ts';
import type { Mode, Problem, RunSettings, Span, State, StateOption, StateSetting, TestDeclaration } from './model.ts';
import type { ParsedFile } from './parse.ts';
import { snippet } from './source.ts';
import type {
  DeclaredAt,
  Diagnostic,
  FileRecord,
  Framework,
  HookCounts,
  MetaValue,
  SettingSource,
  StateSource,
  SuiteRecord,
  TestRecord,
  TestState,
} from './types.ts';

/** @inline */
export type CommentsMode = 'all' | 'non-active' | 'none';

export interface FileRecords {
  file: FileRecord;
  suites: SuiteRecord[];
  tests: TestRecord[];
  diagnostics: Diagnostic[];
}

/** What the config the file uses sets for its tests, where the file sets nothing. */
export interface ConfigDefaults {
  /** A run setting the config sets; null when its projects set different values or it depends on a condition. */
  timeout?: number | null;
  retry?: RunSettings['retry'] | null;
  repeats?: number | null;
  /** The source text of a run setting the config sets under a condition; null for any other. */
  timeoutText: string | null;
  retryText: string | null;
  repeatsText: string | null;
  /** Whether tests run in parallel unless the file says otherwise: Playwright's `fullyParallel`, Vitest's `sequence.concurrent`. */
  parallel: boolean | null | undefined;
}

/** What a Vitest tag the config defines sets on the tests that carry it. */
export interface TagOptions {
  skip?: boolean;
  only?: boolean;
  todo?: boolean;
  fails?: boolean;
  concurrent?: boolean;
  run: RunSettings;
  meta?: Record<string, MetaValue>;
}

export interface TagDefinition {
  name: string;
  /** Lower numbers win when two tags set the same option; a tag without one loses to every tag with one. */
  priority: number | null;
  options: TagOptions;
}

/** The tags the Vitest config defines (Vitest 4.1). */
export interface VitestTags {
  definitions: TagDefinition[];
  /** `strictTags`: a tag the config doesn't define fails the file while it loads. */
  isStrict: boolean;
  /** From Vitest 5 a tag's options win over the describe's around the test; before, the describe's win. */
  beatsDescribes: boolean;
}

/** What the config the file uses gives it. */
export interface FileConfig {
  /**
   * Why a `.only` fails, from Playwright's `forbidOnly` or Vitest's `allowOnly`, and whether it surely does; null when
   * it doesn't.
   */
  forbidOnly: { message: string; isSure: boolean } | null;
  /** The names of the projects that run a test, null when unknown, and what they set for it. */
  forTest(
    test: TestRecord,
    suites: SuiteRecord[],
  ): {
    projects: string[] | null;
    defaults: ConfigDefaults | null;
    forbidOnly?: FileConfig['forbidOnly'];
  };
  /** Vitest's tags; null when the scan can't work them out, or the projects that run the file define different ones. */
  tags: VitestTags | null;
  /** The tags Playwright's config `tag` gives every test, before the test's own. */
  configTags: string[];
}

interface RecordOptions {
  vitestConcurrency: ConcurrencyRules | null;
  relativeFilePath: string;
  framework: Framework;
  /** Jasmine's focus rules apply: for Jasmine, and for WebdriverIO on Jasmine. */
  focusesLikeJasmine: boolean;
  /** From 4.0.17, Vitest selects inner focused tests and suites over unmarked siblings in a focused suite. */
  narrowsVitestFocus: boolean;
  comments: CommentsMode;
  isTypeTest: boolean;
  /** A Vitest 5 benchmark file, such as `*.bench.ts`. */
  isBenchmarkFile: boolean;
  config: FileConfig | null;
  /** What a test runs, for its `dependencyHash`. */
  dependencies: (test: PendingTest) => Dependencies;
}

interface Chosen {
  setting: StateSetting;
  source: StateSource;
}

/**
 * The states of a describe that win over those of the describes inside it and of the test itself: node:test creates
 * nothing inside a skipped describe, and in Bun the outermost skipped or todo describe decides (checked with Node.js
 * 26.12.1 and Bun 1.2.23, 1.3.14 and 1.4.4). Elsewhere the state nearest the test wins.
 */
const OVERRIDING_DESCRIBES: Record<Framework, TestState[]> = {
  playwright: [],
  vitest: [],
  jest: [],
  mocha: [],
  jasmine: [],
  cypress: [],
  webdriverio: [],
  node: ['skip'],
  bun: ['skip', 'todo'],
};

/**
 * The state the runner applies, from the candidates nearest the test first. An unconditional skip, fixme or todo wins
 * over an unconditional expected failure, since the test doesn't run, and one set while the file loads wins over one
 * in a test or hook body, which then never runs; then the nearest conditional state.
 */
function chooseState(candidates: Chosen[]): Chosen | null {
  const always = candidates.filter((candidate) => candidate.setting.condition === null);
  const stops = always.filter((candidate) => candidate.setting.state !== 'expectedToFail');
  return (
    stops.find((candidate) => !candidate.setting.afterLoad) ?? stops.at(0) ?? always.at(0) ?? candidates.at(0) ?? null
  );
}

/**
 * The first use of each tag the Vitest config doesn't define, by `strictTags` an error that fails the file while it
 * loads, in the order Vitest meets them: the `@module-tag` comments, the describes' `tags` as the describes are called,
 * then the tests'. A use in a function or under a condition only fails the file if that code runs.
 */
function undefinedTags(extraction: Extraction, tags: VitestTags): { problem: Problem; isSure: boolean }[] {
  const defined = new Set(tags.definitions.map(({ name }) => name));
  const declared = (items: (PendingSuite | PendingTest)[]) =>
    items
      .flatMap(({ declaration, site, call, isInCondition, isInFunction }) =>
        declaration.details.tags.map((name) => ({ name, span: site ?? call, isSure: !isInCondition && !isInFunction })),
      )
      .sort((a, b) => a.span.start - b.span.start);
  const uses = [
    ...extraction.fileTags.map((tag) => ({ ...tag, isSure: true })),
    ...declared(extraction.suites),
    ...declared(extraction.tests),
  ].filter(({ name }) => !defined.has(name));
  // Each tag is reported once: at its first use that surely runs, else at its first use.
  const first = new Map<string, (typeof uses)[number]>();
  for (const use of uses) {
    const known = first.get(use.name);
    if (!known || (!known.isSure && use.isSure)) first.set(use.name, use);
  }
  const reported = [...first.values()].sort((a, b) => uses.indexOf(a) - uses.indexOf(b));
  return reported.map(({ name, span, isSure }) => {
    const consequence = isSure
      ? 'Vitest fails the file while it loads, and none of its tests run'
      : 'Vitest fails the file if this code runs while it loads';
    const message = `The Vitest config doesn't define the tag "${name}", so with strictTags ${consequence}.`;
    return { problem: problem('undefined-tag', span, message), isSure };
  });
}

const FLAG_ORDER: State[] = ['skip', 'todo', 'expectedToFail'];
const ALWAYS = { condition: null, reason: null, hasDynamicReason: false };

/** Vitest checks allowOnly during collection, before a hook or a test body can skip the test. */
function skippedAtCollection(setting: StateSetting): boolean {
  return !setting.afterLoad && setting.condition === null && (setting.state === 'skip' || setting.state === 'todo');
}

/**
 * The states of a test's declaration with those of its Vitest tags. Vitest merges the options and then takes `only`
 * over `skip` over `todo`, so a `.only` on either side drops the skip and todo of both.
 */
function declaredStates(
  declared: StateSetting[],
  options: TagOptions | null,
  { isOnly, skipPassedDown, todoPassedDown, failsPassedDown, failsLine }: TestDeclaration,
  tagsFirst: boolean,
  focusedBySuite: boolean,
): Chosen[] {
  const clearsSkip = tagsFirst && options?.skip === false;
  const inheritedSkip = clearsSkip ? undefined : skipPassedDown;
  const states = clearsSkip && skipPassedDown ? skipPassedDown.withoutSkip : declared;
  const own: Chosen[] =
    focusedBySuite || options?.only
      ? failsLine === undefined
        ? []
        : [{ setting: { ...ALWAYS, state: 'expectedToFail', line: failsLine }, source: 'test' }]
      : states.map((setting) => ({ setting, source: 'test' }));
  const inherited: Chosen[] =
    todoPassedDown !== undefined && !inheritedSkip && !(tagsFirst && options?.todo !== undefined)
      ? [{ setting: { ...ALWAYS, state: 'todo', line: todoPassedDown }, source: 'suite' }]
      : [];
  if (failsPassedDown !== undefined && options?.fails === undefined) {
    inherited.push({ setting: { ...ALWAYS, state: 'expectedToFail', line: failsPassedDown }, source: 'suite' });
  }
  if (options === null && !inherited.length) return own;
  // A describe's `skip` option is merged in too, where the scan otherwise leaves it to the describe's own state; the
  // test's own skip, when it has one, sorts first.
  const passed: Chosen[] =
    options === null || inheritedSkip === undefined
      ? []
      : [{ setting: { ...ALWAYS, state: 'skip', line: inheritedSkip.line }, source: 'suite' }];
  const all = [
    ...own,
    ...passed,
    ...inherited,
    ...(options ? tagStates(options).map((setting) => ({ setting, source: 'config' as const })) : []),
  ];
  const kept =
    isOnly || focusedBySuite || options?.only ? all.filter(({ setting }) => setting.state === 'expectedToFail') : all;
  return kept.sort((a, b) => FLAG_ORDER.indexOf(a.setting.state) - FLAG_ORDER.indexOf(b.setting.state));
}

/** The states the options of a test's Vitest tags set. */
function tagStates(options: TagOptions): StateSetting[] {
  const states: [boolean | undefined, State][] = [
    [options.skip, 'skip'],
    [options.todo, 'todo'],
    [options.fails, 'expectedToFail'],
  ];
  return states.filter(([isSet]) => isSet === true).map(([, state]) => ({ ...ALWAYS, state, line: null }));
}

/** The scope and the scopes around it, innermost first. */
function outward(scope: Scope): Scope[] {
  const scopes: Scope[] = [];
  for (let current: Scope | null = scope; current; current = current.parent) scopes.push(current);
  return scopes;
}

function suiteOf(scope: Scope): PendingSuite {
  return scope.suite as PendingSuite;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/** The statements inside a callback, or its expression when it has no block body. */
function bodyNodes(fn: FunctionNode): Node[] {
  const body = fn.body as FunctionBody | Node;
  return body.type === 'BlockStatement' ? body.body : [body];
}

/** Where a run setting of a scope is written, for a test in it: the file, or a describe. */
function placeOf(scope: Scope): SettingSource {
  return scope.kind === 'file' ? 'file' : 'suite';
}

function addHooks(scopes: Scope[]): HookCounts {
  const total = noHooks();
  for (const scope of scopes) {
    for (const name of Object.keys(total) as (keyof HookCounts)[]) total[name] += scope.hooks[name];
  }
  return total;
}

type RunKeys = Pick<
  TestRecord,
  'timeout' | 'isSlow' | 'slowCondition' | 'retries' | 'retryDelay' | 'retryCondition' | 'repeats'
>;

/**
 * The run settings that apply, from the places that set them, nearest first: the first that sets a key wins, and any
 * `test.slow()` makes the test slow.
 */
function runKeys(places: RunSettings[]): RunKeys {
  const first = <K extends keyof RunSettings>(key: K) => places.find((place) => place[key] !== undefined)?.[key];
  const retry = first('retry');
  const slows = places.flatMap((place) => place.slow ?? []);
  return {
    timeout: first('timeout') ?? null,
    isSlow: slows.length > 0,
    slowCondition: eitherCondition(anySlow(slows).conditions ?? []) || null,
    retries: retry?.count ?? null,
    retryDelay: retry?.delay ?? null,
    retryCondition: retry?.condition ?? null,
    repeats: first('repeats') ?? null,
  };
}

type RunSources = Pick<
  TestRecord,
  'timeoutSource' | 'retriesSource' | 'repeatsSource' | 'timeoutConfigText' | 'retriesConfigText' | 'repeatsConfigText'
>;

/** A test's run settings from the file, and where each comes from: the nearest place that sets it. */
function testRun(places: { run: RunSettings; source: SettingSource }[]): RunKeys & RunSources {
  const from = (key: keyof RunSettings) => places.find((place) => place.run[key] !== undefined)?.source ?? null;
  return {
    ...runKeys(places.map((place) => place.run)),
    timeoutSource: from('timeout'),
    retriesSource: from('retry'),
    repeatsSource: from('repeats'),
    timeoutConfigText: null,
    retriesConfigText: null,
    repeatsConfigText: null,
  };
}

/** A test's run settings, with what the config sets where the file sets nothing. */
function withConfig<T extends RunKeys & RunSources>(fromFile: T, config: ConfigDefaults | null): T {
  const run = { ...fromFile };
  if (run.timeoutSource === null && config?.timeout !== undefined) {
    run.timeout = config.timeout;
    run.timeoutSource = 'config';
    run.timeoutConfigText = config.timeoutText;
  }
  if (run.retriesSource === null && config?.retry !== undefined) {
    run.retries = config.retry?.count ?? null;
    run.retryDelay = config.retry?.delay ?? null;
    run.retryCondition = config.retry?.condition ?? null;
    run.retriesSource = 'config';
    run.retriesConfigText = config.retryText;
  }
  if (run.repeatsSource === null && config?.repeats !== undefined) {
    run.repeats = config.repeats;
    run.repeatsSource = 'config';
    run.repeatsConfigText = config.repeatsText;
  }
  return run;
}

/** The record of a scanned file, from its records and the hooks at its top level. */
export function fileRecord(
  relativeFilePath: string,
  hooks: HookCounts,
  records: Pick<FileRecords, 'suites' | 'tests'>,
): FileRecord {
  return {
    relativeFilePath,
    fileName: relativeFilePath.slice(relativeFilePath.lastIndexOf('/') + 1),
    config: null,
    hooks,
    sharedHookWaits: [],
    suiteCount: records.suites.length,
    testCount: records.tests.length,
  };
}

/** Whether a function's block holds no statements; comments are not statements. */
function hasNoStatements(fn: FunctionNode | null): boolean {
  const body = fn?.body;
  return body?.type === 'BlockStatement' && body.body.length === 0;
}

/** The number of times the runner repeats a test: its own cases times those of each describe table around it. */
function repetitions(counts: (number | null)[]): number | null {
  let product: number | null = 1;
  for (const count of counts) product = product === null || count === null ? null : product * count;
  return product;
}

class RecordBuilder {
  private readonly parsed: ParsedFile;
  private readonly options: RecordOptions;
  private readonly fileName: string;
  private readonly ordinals = new Map<string, number>();
  private readonly suiteIds = new Map<Scope, string>();
  private readonly testIds = new Map<PendingTest, string>();
  private readonly diagnostics: Diagnostic[] = [];
  /** The line of the first problem for which the runner refuses the file; null when it loads. */
  private rejectedAt: number | null = null;
  private readonly rejectedScopes = new Map<Scope, { line: number; offset: number }>();
  /** Whether the tests declared before the line that stops the file loading still run. */
  private keepsEarlierTests = false;
  /** Jest: the describes with a test of their own that uses `.only`, which then keep their mode from their others. */
  private focused = new Set<Scope>();
  /** Jasmine: scopes with a focused spec or describe below them, whose own focus Jasmine gives up for the inner one. */
  private focusedBelow = new Set<Scope>();
  private readonly inheritedVitestFocus = new Map<PendingTest, Scope>();

  constructor(parsed: ParsedFile, options: RecordOptions) {
    this.parsed = parsed;
    this.options = options;
    this.fileName = options.relativeFilePath.slice(options.relativeFilePath.lastIndexOf('/') + 1);
  }

  build(extraction: Extraction): FileRecords {
    const duplicates = this.duplicates(extraction.tests);
    const tags = this.options.framework === 'vitest' ? (this.options.config?.tags ?? null) : null;
    const testProblems = extraction.tests.flatMap((test) =>
      test.problems.map((item) => ({ ...item, scope: test.scope })),
    );
    // With the config's tags known, what they do is in the records, unless a tag can't be worked out.
    const isTagMissing = [...extraction.problems, ...testProblems].some((item) => item.code === 'unresolved-tag');
    const undefinedUses = tags?.isStrict ? undefinedTags(extraction, tags) : [];
    const problems = [
      ...extraction.problems.filter((item) => tags === null || isTagMissing || item.code !== 'config-may-change-state'),
      ...undefinedUses.map((use) => use.problem),
    ];
    const rejecting = [...problems, ...testProblems, ...duplicates.map((item) => item.problem)].filter(
      (item) =>
        REJECTS_FILE[this.options.framework].has(item.code) &&
        item.code !== 'undefined-tag' &&
        item.afterLoad !== true &&
        // A warning of a code that rejects files, as for Jest's .each without a body, leaves the file loading.
        (item.level ?? LEVELS[item.code]) === 'error',
    );
    // Each of these problems points at the code that causes it. Vitest meets the tags in the order they are listed.
    const firstTag = undefinedUses.find((use) => use.isSure)?.problem;
    const contained = (item: Problem) =>
      ['node', 'bun'].includes(this.options.framework) && item.scope?.kind === 'describe';
    for (const item of rejecting.filter(contained).sort((a, b) => (a.node as Span).start - (b.node as Span).start)) {
      const scope = item.scope as Scope;
      const offset = (item.node as Span).start;
      if (!this.rejectedScopes.has(scope))
        this.rejectedScopes.set(scope, { offset, line: this.parsed.source.line(offset) });
    }
    const lines = [...rejecting.filter((item) => !contained(item)), ...(firstTag ? [firstTag] : [])].map((item) =>
      this.parsed.source.line((item.node as Span).start),
    );
    if (lines.length > 0) this.rejectedAt = Math.min(...lines);
    if (extraction.registrationStoppedAt !== undefined) this.rejectedAt = extraction.registrationStoppedAt;
    this.keepsEarlierTests = rejecting.length > 0 && rejecting.every((item) => item.keepsEarlierTests === true);
    this.focused = new Set(extraction.tests.filter((test) => test.declaration.isOnly).map((test) => test.scope));
    const focusedAt = [
      ...extraction.tests.filter((test) => test.declaration.isOnly).map((test) => test.scope),
      // A describe's scope is inside the file's, so it has a parent.
      ...extraction.suites.filter((suite) => suite.declaration.isOnly).map((suite) => suite.scope.parent as Scope),
    ];
    this.focusedBelow = new Set(focusedAt.flatMap((scope) => outward(scope)));
    // A named callback can place a child before its calling parent in source order.
    for (const { scope, declaration } of extraction.suites) {
      const parents = outward(scope).slice(1, -1).reverse();
      // Mark describe ids so that a describe and test with the same title in the same place differ.
      this.suiteIds.set(
        scope,
        this.id(['describe', this.describeTitles(parents), declaration.title?.withoutTags ?? '']),
      );
    }
    const suites = extraction.suites.map((suite) => this.suite(suite));
    const tests = extraction.tests.map((test) => this.test(test, suites));
    // A subtest in a named callback can precede its parent's declaration in source order.
    for (const [index, pending] of extraction.tests.entries()) {
      if (pending.parent) tests[index].parentTestId = this.testIds.get(pending.parent) as string;
      const focusedSuite = this.inheritedVitestFocus.get(pending);
      if (focusedSuite && this.focusedBelow.has(focusedSuite)) tests[index].isOnly = false;
    }
    for (const item of problems) {
      const found = this.diagnostic(item);
      const isSure = undefinedUses.find((use) => use.problem === item)?.isSure ?? true;
      this.diagnostics.push(isSure ? found : { ...found, level: 'warning' });
    }
    for (const { index, problem: item } of duplicates) {
      this.diagnostics.push(this.diagnostic(item, tests[index].id));
    }
    this.diagnostics.push(...duplicateIdDiagnostics([...suites, ...tests], this.options.relativeFilePath));
    // Diagnostics for the whole file have no line, which sorts as 0, before the others.
    const diagnostics = this.diagnostics.sort(
      (a, b) => Number(a.lineStart) - Number(b.lineStart) || Number(a.columnStart) - Number(b.columnStart),
    );
    const file = fileRecord(this.options.relativeFilePath, extraction.hooks, { suites, tests });
    file.sharedHookWaits = extraction.sharedWaits.map(({ name, lineStart, scope, waits }) => {
      const ms = waits.sharedHookMs;
      const hasNonLiteral = waits.hasNonLiteral;
      return {
        framework: this.options.framework,
        id: this.id(['shared', this.suiteIds.get(scope), name]),
        relativeFilePath: this.options.relativeFilePath,
        lineStart,
        fullName: name,
        ms,
        hasNonLiteral,
        detail: [ms > 0 ? `${ms}ms` : '', hasNonLiteral ? 'dynamic wait' : ''].filter(Boolean).join(' + '),
      };
    });
    return {
      file,
      suites,
      tests,
      diagnostics,
    };
  }

  private diagnostic(item: Problem, testId: string | null = null): Diagnostic {
    if (item.scope && this.rejectedScopes.has(item.scope)) {
      const effect =
        this.options.framework === 'node'
          ? 'fails this describe; its earlier tests and tests outside it still run'
          : 'fails this describe; tests outside it still run';
      item = {
        ...item,
        message: item.message
          .replace('fails the file and runs none of its tests', effect)
          .replace('fails the file', effect),
      };
    }
    return toDiagnostic(item, this.options.relativeFilePath, this.parsed.source, testId);
  }

  private position(node: Span) {
    const start = this.parsed.source.position(node.start);
    const end = this.parsed.source.position(node.end);
    return { lineStart: start.line, lineEnd: end.line, columnStart: start.column, columnEnd: end.column };
  }

  private declaredAt(written: Written | null): DeclaredAt | null {
    if (!written) return null;
    const { line, column } = written.source.position(written.start);
    return { relativeFilePath: written.relativeFilePath, lineStart: line, columnStart: column };
  }

  /** Each describe's titles without tags, outermost first; anonymous describes are left out. */
  private describeTitles(scopes: Scope[]): string[] {
    return scopes.flatMap((scope) => suiteOf(scope).declaration.title?.withoutTags ?? []);
  }

  private id(parts: unknown[]): string {
    const key = JSON.stringify(parts);
    const ordinal = this.ordinals.get(key) ?? 0;
    this.ordinals.set(key, ordinal + 1);
    return shortHash(JSON.stringify([this.options.relativeFilePath, ...parts, ordinal]));
  }

  /**
   * Reports a `.only` that the config's `forbidOnly` makes fail the run, at `located`; one under a condition is a
   * warning. `call` is the `.only` call when it is in this file, whose callee the diagnostic shows.
   */
  private forbidOnly(located: Span, call: CallExpression | null, override?: FileConfig['forbidOnly']): void {
    const forbid = override === undefined ? (this.options.config?.forbidOnly ?? null) : override;
    if (forbid === null) return;
    const callee = call && snippet(this.parsed.source.text.slice(call.callee.start, call.callee.end));
    const found = problem('forbidden-only', located, forbid.message, callee);
    this.diagnostics.push(this.diagnostic(forbid.isSure ? found : { ...found, level: 'warning' }));
  }

  private suite(pending: PendingSuite): SuiteRecord {
    const { scope, declaration, call } = pending;
    const skipped =
      this.options.framework === 'vitest' && outward(scope).some((parent) => parent.states.some(skippedAtCollection));
    if (declaration.isOnly && !skipped) this.forbidOnly(pending.site ?? call, pending.site ? null : call);
    const parents = outward(scope).slice(1, -1).reverse();
    const title = declaration.title;
    const id = this.suiteIds.get(scope) as string;
    const chosen = chooseState(scope.states.map((setting) => ({ setting, source: 'suite' as const })));
    const state = chosen?.setting.state;
    const fn = declaration.fn ?? declaration.hashed;
    return {
      id,
      parentId: parents.length > 0 ? (this.suiteIds.get(parents[parents.length - 1]) as string) : null,
      bodyHash: fn ? hashNodes(bodyNodes(fn), pending.cuts) : null,
      relativeFilePath: this.options.relativeFilePath,
      fileName: this.fileName,
      ...this.position(pending.site ?? call),
      declaredAt: this.declaredAt(pending.declaredAt),
      title: title?.text ?? '',
      titleWithoutTags: title?.withoutTags ?? '',
      hasDynamicTitle: title?.isDynamic ?? false,
      path: [...parents, scope].flatMap((item) => suiteOf(item).declaration.title?.text ?? []),
      isSkipped: state === 'skip',
      isFixme: state === 'fixme',
      isTodo: state === 'todo',
      isExpectedToFail: state === 'expectedToFail',
      isOnly: scope.isOnly,
      isConditional: (chosen?.setting.condition ?? null) !== null,
      condition: chosen?.setting.condition ?? null,
      reason: chosen?.setting.reason ?? null,
      hasDynamicReason: chosen?.setting.hasDynamicReason ?? false,
      isParallel:
        declaration.vitestConcurrency && this.options.vitestConcurrency
          ? suiteConcurrency({}, declaration.vitestConcurrency, this.options.vitestConcurrency).concurrent === true
          : scope.mode === 'parallel',
      isSerial: scope.mode === 'serial',
      isShuffled: declaration.isShuffled,
      isParameterized: declaration.isParameterized,
      caseIndex: pending.caseIndex,
      tags: unique(scope.details.tags),
      annotations: scope.details.annotations,
      locks: unique(scope.details.locks),
      meta: scope.details.meta,
      hooks: { ...scope.hooks },
      ...runKeys([scope.details.run]),
    };
  }

  /** What the config's Vitest tags set on a test with `tags`, merged as Vitest merges them; null when none applies. */
  private tagOptions(tags: string[], ownStateOptions: StateOption[]): TagOptions | null {
    const definitions = this.options.config?.tags?.definitions ?? [];
    const applied = tags.flatMap((name) => definitions.filter((definition) => definition.name === name));
    if (applied.length === 0) return null;
    // Vitest applies the tags from the highest number to the lowest, so the lowest wins; a tag without one goes first.
    const rank = ({ priority }: TagDefinition) => priority ?? Infinity;
    applied.sort((a, b) => rank(b) - rank(a));
    const merged: TagOptions = { run: {} };
    for (const { options } of applied) {
      const { run, meta, ...flags } = options;
      Object.assign(merged, flags);
      Object.assign(merged.run, run);
      if (meta) merged.meta = { ...merged.meta, ...meta };
    }
    // Vitest merges the test's own options over its tags', so `skip: false` runs a test whose tag skips it.
    for (const option of ownStateOptions) merged[option] = undefined;
    return merged;
  }

  /**
   * A Jest test's state, as jest-circus decides it: a describe takes its own `.only` or `.skip`, else the mode around
   * it; a test without a mode of its own takes its describe's, unless that describe is `.only` and has a test of its
   * own that uses `.only`. A skipped describe skips every test in it, a todo or a `.only` too, and a `.only` there
   * focuses nothing.
   */
  private jestState(pending: PendingTest, scopes: Scope[]): { chosen: Chosen | null; isOnly: boolean } {
    const { declaration } = pending;
    const marked = scopes.find((scope) => scope.isOnly || scope.states.some((setting) => setting.state === 'skip'));
    const skippedBy = marked && !marked.isOnly ? marked.states.find((setting) => setting.state === 'skip') : undefined;
    const own = (state: State) => declaration.states.find((setting) => setting.state === state);
    const passesOnly = marked?.isOnly === true && !this.focused.has(pending.scope);
    if (skippedBy) {
      return {
        chosen: own('skip')
          ? { setting: own('skip') as StateSetting, source: 'test' }
          : { setting: skippedBy, source: 'suite' },
        isOnly: false,
      };
    }
    const setting = own('skip') ?? own('todo') ?? own('expectedToFail');
    return { chosen: setting ? { setting, source: 'test' } : null, isOnly: declaration.isOnly || passesOnly };
  }

  /**
   * Where Jasmine's focus on a spec sits, as an index into its `scopes`, from the innermost: -1 for a `fit`, the
   * `fdescribe` around it with no focused spec or describe below, as Jasmine runs only the innermost focus, or null
   * when the spec isn't focused (checked with Jasmine 4.6.0 and 7.0.0).
   */
  private jasmineFocus(pending: PendingTest, scopes: Scope[]): number | null {
    if (pending.declaration.isOnly) return -1;
    const nearest = scopes.findIndex((scope) => scope.isOnly);
    return nearest !== -1 && !this.focusedBelow.has(scopes[nearest]) ? nearest : null;
  }

  /** Mocha keeps a suite's own focused tests first, otherwise only its innermost focused suites. */
  private mochaFocus(pending: PendingTest, scopes: Scope[]): boolean {
    for (const scope of [...scopes].reverse()) {
      if (this.focused.has(scope)) return pending.scope === scope && pending.declaration.isOnly;
      if (scope.isOnly && !this.focusedBelow.has(scope)) return true;
      if (!this.focusedBelow.has(scope)) return false;
    }
    return pending.declaration.isOnly;
  }

  private test(pending: PendingTest, suites: SuiteRecord[]): TestRecord {
    const { declaration } = pending;
    const dependencies = this.options.dependencies(pending);
    // A test from an imported helper is placed at the call in this file that registers it.
    const located = pending.site ?? pending.call;
    const scopes = outward(pending.scope);
    const describes = scopes.filter((scope) => scope.kind === 'describe').reverse();
    const title = declaration.title;
    const parents: PendingTest[] = [];
    for (let parent = pending.parent; parent; parent = parent.parent) parents.unshift(parent);
    const parentTitles = parents.map((parent) => parent.declaration.title.withoutTags);
    const id = this.id(
      parents.length > 0
        ? [this.describeTitles(describes), parentTitles, title.withoutTags]
        : [this.describeTitles(describes), title.withoutTags],
    );
    this.testIds.set(pending, id);
    const fileScope = scopes[scopes.length - 1];
    const tags = unique([
      ...(this.options.config?.configTags ?? []),
      ...fileScope.details.tags,
      ...describes.flatMap((scope) => scope.details.tags),
      ...declaration.details.tags,
    ]);
    const fromTags = this.tagOptions(tags, declaration.ownStateOptions ?? []);
    const focusedBySuite = declaration.inheritsOnly === true && fromTags?.only !== false;
    const declaredOnly = declaration.isOnly || focusedBySuite || fromTags?.only === true;
    if (this.options.narrowsVitestFocus) {
      // Tag and inherited options can focus a sibling that appears later in the file.
      if (declaredOnly) {
        for (const scope of scopes) this.focusedBelow.add(scope);
      } else {
        const nearest = scopes.find((scope) => scope.isOnly);
        if (nearest) this.inheritedVitestFocus.set(pending, nearest);
      }
    }
    // In Vitest 5 the options of a test's tags win over those the describes pass down; before, the describes' win.
    const tagsFirst = this.options.config?.tags?.beatsDescribes ?? true;
    const tagged = <T>(own: T[], tag: T[], around: T[]) =>
      tagsFirst ? [...own, ...tag, ...around] : [...own, ...around, ...tag];
    const jest = this.options.framework === 'jest' ? this.jestState(pending, scopes) : null;
    const focus = this.options.focusesLikeJasmine
      ? pending.registrationStoppedAt === undefined
        ? this.jasmineFocus(pending, scopes)
        : null
      : undefined;
    const mocha =
      !this.options.focusesLikeJasmine && ['mocha', 'cypress', 'webdriverio'].includes(this.options.framework);
    // A focus inside an `xdescribe` runs, as the describe's own skip doesn't reach it; `pending()` still does. An
    // `xdescribe` inside the focus stays skipped.
    const declaredSkip = (scope: Scope, index: number, setting: StateSetting) =>
      typeof focus === 'number' &&
      index > focus &&
      scope.kind === 'describe' &&
      suiteOf(scope).declaration.states.includes(setting);
    const overriding = OVERRIDING_DESCRIBES[this.options.framework];
    const around = scopes.flatMap((scope, index) =>
      scope.states
        .filter(
          (setting) =>
            !declaredSkip(scope, index, setting) &&
            !(this.options.framework === 'vitest' && setting.state === 'expectedToFail'),
        )
        .map((setting) => ({
          setting,
          source: scope.kind === 'file' ? ('file' as const) : ('suite' as const),
          overrides:
            overriding.includes(setting.state) &&
            scope.kind === 'describe' &&
            suiteOf(scope).declaration.states.includes(setting),
        })),
    );
    const chosen = jest
      ? jest.chosen
      : chooseState([
          // Outermost first, as the outermost of them decides.
          ...around.filter((candidate) => candidate.overrides).reverse(),
          ...declaredStates(
            pending.states.slice(0, declaration.states.length),
            fromTags,
            declaration,
            tagsFirst,
            focusedBySuite,
          ),
          ...pending.states.slice(declaration.states.length).map((setting) => ({ setting, source: 'test' as const })),
          // A test the declaration skips never runs its body, so its subtests never run; one its body skips still runs it.
          ...parents.flatMap((parent) =>
            parent.declaration.states.map((setting) => ({ setting, source: 'suite' as const })),
          ),
          ...around.filter((candidate) => !candidate.overrides),
        ]);
    // When the runner refuses the file, no test in it runs, whatever else is written, or none after the refused call.
    const scopeFailureLine =
      (this.rejectedAt === null ? pending.registrationStoppedAt : undefined) ??
      scopes
        .map((scope) => this.rejectedScopes.get(scope))
        .find(
          (failure) => failure !== undefined && (this.options.framework === 'bun' || located.start >= failure.offset),
        )?.line;
    const rejected =
      scopeFailureLine !== undefined ||
      (this.rejectedAt !== null &&
        !(this.keepsEarlierTests && this.parsed.source.line(located.start) < this.rejectedAt));
    const state: TestState = rejected ? 'notLoaded' : (chosen?.setting.state ?? 'active');
    const setting = rejected ? null : (chosen?.setting ?? null);
    const suitePath = [
      ...describes.flatMap((scope) => suiteOf(scope).declaration.title?.text ?? []),
      ...parents.map((parent) => parent.declaration.title.text),
    ];
    const tagConcurrent = fromTags?.concurrent;
    const tagMode: Mode | null = tagConcurrent === undefined ? null : tagConcurrent ? 'parallel' : 'default';
    const [mode = null] = tagged(
      [declaration.mode],
      [tagMode],
      [
        ...(this.options.framework === 'node' ? parents.map((parent) => parent.declaration.mode).reverse() : []),
        ...scopes.map((scope) => scope.mode),
      ],
    ).filter((item) => item !== null);
    const meta: Record<string, MetaValue> = {};
    for (const values of [fromTags?.meta, ...describes.map((scope) => scope.details.meta), declaration.details.meta]) {
      Object.assign(meta, values);
    }
    const isOnly = jest
      ? jest.isOnly
      : focus !== undefined
        ? focus !== null
        : mocha
          ? this.mochaFocus(pending, scopes)
          : declaredOnly || scopes.some((scope) => scope.isOnly);
    const comments =
      this.options.comments === 'all' || (this.options.comments === 'non-active' && state !== 'active')
        ? pending.comments
        : [];
    // `describe.each` and `describe.for` repeat every test inside them, as the test's own `.each` does.
    const tables = [declaration, ...describes.map((scope) => suiteOf(scope).declaration)].filter(
      (item) => item.isParameterized,
    );
    for (const item of pending.problems) this.diagnostics.push(this.diagnostic(item, id));
    if (declaration.usesBench && !this.options.isBenchmarkFile) {
      const message =
        'The test uses the bench fixture, which Vitest only provides in benchmark files such as *.bench.ts; elsewhere the test fails.';
      this.diagnostics.push(this.diagnostic(problem('bench-outside-benchmark-file', located, message), id));
    }
    if (declaration.isOnly && this.options.framework !== 'vitest')
      this.forbidOnly(located, pending.site ? null : pending.call);
    // A loop the scan counts is described by caseCount, as a table is.
    if (pending.loops.includes(null)) {
      this.diagnostics.push(
        this.diagnostic(
          problem(
            'test-in-loop',
            located,
            "The test is declared in a loop the scan can't count; it is listed once, while the runner creates one test per pass.",
          ),
          id,
        ),
      );
    }
    if (declaredOnly && chosen && chosen.source !== 'test' && chosen.setting.state === 'skip') {
      this.diagnostics.push(
        this.diagnostic(
          problem(
            'only-in-skipped-describe',
            located,
            'The test uses .only, but a describe around it is skipped, so it is skipped too.',
          ),
          id,
        ),
      );
    }
    const record: TestRecord = {
      id,
      bodyHash: declaration.hashed ? hashNodes([declaration.hashed]) : null,
      dependencyHash: dependencies.hash,
      dependencies: dependencies.files,
      hasUnfollowedDependencies: dependencies.unfollowed.length > 0,
      dependencyGlobs: dependencies.globs,
      unfollowedDependencies: dependencies.unfollowed,
      suiteId: describes.length > 0 ? (this.suiteIds.get(describes[describes.length - 1]) as string) : null,
      parentTestId: null,
      suitePath,
      relativeFilePath: this.options.relativeFilePath,
      fileName: this.fileName,
      ...this.position(located),
      declaredAt: this.declaredAt(pending.declaredAt),
      title: title.text,
      titleWithoutTags: title.withoutTags,
      hasDynamicTitle: title.isDynamic,
      fullName: [...suitePath, title.text].join(' > '),
      isTypeTest: this.options.isTypeTest,
      state,
      isActive: state === 'active',
      isSkipped: state === 'skip',
      isFixme: state === 'fixme',
      isTodo: state === 'todo',
      isExpectedToFail: state === 'expectedToFail',
      isNotLoaded: state === 'notLoaded',
      isOnly,
      isConditional: (setting?.condition ?? null) !== null,
      condition: setting?.condition ?? null,
      reason: setting?.reason ?? null,
      hasDynamicReason: setting?.hasDynamicReason ?? false,
      stateSource:
        scopeFailureLine !== undefined && pending.scope.kind === 'describe'
          ? 'suite'
          : rejected
            ? 'file'
            : (chosen?.source ?? null),
      stateLine: scopeFailureLine ?? (rejected ? this.rejectedAt : (setting?.line ?? null)),
      isParallel: mode === 'parallel',
      isSerial: mode === 'serial',
      tags,
      annotations: [...describes.flatMap((scope) => scope.details.annotations), ...pending.annotations],
      comments,
      locks: unique([
        ...fileScope.details.locks,
        ...describes.flatMap((scope) => scope.details.locks),
        ...declaration.details.locks,
      ]),
      meta: Object.keys(meta).length > 0 ? meta : null,
      hooks: addHooks(scopes),
      fixedWaits: scopes.reduce(
        (total, { fixedWaits }) => ({
          perTestMs: total.perTestMs + fixedWaits.perTestMs,
          sharedHookMs: total.sharedHookMs + fixedWaits.sharedHookMs,
          hasNonLiteral: total.hasNonLiteral || fixedWaits.hasNonLiteral,
          hasVariableCount: total.hasVariableCount || fixedWaits.hasVariableCount,
          traversalLimited: total.traversalLimited || fixedWaits.traversalLimited,
        }),
        pending.fixedWaits,
      ),
      // Calls in the body and in `beforeEach` hooks run last, so they win over what the describes set.
      ...testRun([
        { run: pending.run, source: 'test' },
        ...scopes.map((scope) => ({ run: scope.hookRun, source: placeOf(scope) })),
        ...tagged(
          [{ run: declaration.details.run, source: 'test' as const }],
          [{ run: fromTags?.run ?? {}, source: 'config' as const }],
          scopes.map((scope) => ({ run: scope.details.run, source: placeOf(scope) })),
        ),
      ]),
      fixtures: unique([...declaration.fixtures, ...[...scopes].reverse().flatMap((scope) => scope.hookFixtures)]),
      hasAssertionCall: pending.hasAssertionCall,
      assertionCount: pending.assertionCount,
      weakAssertionCount: pending.weakAssertionCount,
      vacuousAssertionCount: pending.vacuousAssertionCount,
      unawaitedAssertionCount: pending.unawaitedAssertionCount,
      ineffectiveAssertionCount: pending.ineffectiveAssertionCount,
      specificAssertions: pending.specificAssertions,
      expectCount: pending.expectCount,
      expectedAssertions: pending.expectedAssertions,
      expectsAssertions: pending.expectsAssertions,
      hasEmptyBody: hasNoStatements(declaration.hashed),
      steps: pending.steps,
      isBenchmark: this.options.isBenchmarkFile || declaration.usesBench,
      isParameterized: tables.length > 0,
      caseCount:
        tables.length > 0 || pending.isInLoop
          ? repetitions([...tables.map((item) => item.caseCount), ...pending.loops])
          : null,
      caseIndex: pending.caseIndex,
      isInLoop: pending.isInLoop,
      isInCondition: pending.isInCondition,
      isInFunction: pending.isInFunction,
      projects: null,
    };
    const { projects, defaults, forbidOnly } = this.options.config?.forTest(record, suites) ?? {
      projects: null,
      defaults: null,
    };
    const skippedOnly = chosen && skippedAtCollection(chosen.setting);
    if (declaredOnly && this.options.framework === 'vitest' && !skippedOnly) {
      this.forbidOnly(located, pending.site ? null : pending.call, forbidOnly);
    }
    return {
      ...withConfig(record, defaults),
      isParallel: this.options.vitestConcurrency
        ? legacyVitestParallel(
            this.options.vitestConcurrency,
            describes.map((scope) => suiteOf(scope).declaration.vitestConcurrency),
            declaration.vitestConcurrency,
            fromTags?.concurrent,
            defaults?.parallel,
          )
        : record.isParallel || (mode === null && defaults?.parallel === true),
      projects,
    };
  }

  /**
   * Tests with the same title. Playwright compares the whole title path in the file, without anonymous describes, and
   * refuses to load the file; Vitest allows duplicates, so they are only worth a warning there, within a describe.
   */
  private duplicates(pending: PendingTest[]): { index: number; problem: Problem }[] {
    const playwright = this.options.framework === 'playwright';
    const seen = new Map<Scope | null, Set<string>>();
    const found: { index: number; problem: Problem }[] = [];
    for (const [index, test] of pending.entries()) {
      if (test.declaration.title.isDynamic) continue;
      const describes = outward(test.scope).filter((scope) => scope.kind === 'describe');
      // A describe title the scan can't work out keeps its source text, the same on every pass of a loop, while the
      // runner's titles differ.
      if (playwright && describes.some((scope) => suiteOf(scope).declaration.title?.isDynamic)) continue;
      const titles = describes.flatMap((scope) => suiteOf(scope).declaration.title?.text ?? []).reverse();
      // In a loop, a title path that never changes is registered again on each pass.
      const repeated = playwright && test.passes.some((passes) => passes !== null && passes > 1);
      if (repeated) {
        const message =
          'The test is declared in a loop with the same title on each pass, so Playwright fails to load the file and runs no tests at all.';
        const item = problem('duplicate-title', test.site ?? test.call, message, test.declaration.title.text);
        found.push({ index, problem: { ...item, level: 'error' } });
        continue;
      }
      const group = playwright ? null : test.scope;
      const key = JSON.stringify(playwright ? [...titles, test.declaration.title.text] : test.declaration.title.text);
      const keys = seen.get(group) ?? new Set<string>();
      seen.set(group, keys);
      if (keys.has(key)) {
        const message = playwright
          ? 'Another test in the file has the same title path, so Playwright fails to load the file and runs no tests at all.'
          : 'Another test in the same describe has the same title.';
        const item = problem('duplicate-title', test.site ?? test.call, message, test.declaration.title.text);
        found.push({ index, problem: playwright ? { ...item, level: 'error' } : item });
      }
      keys.add(key);
    }
    return found;
  }
}

/** An error for each id used by more than one record. Ordinals keep ids apart, so only a hash collision causes one. */
export function duplicateIdDiagnostics(records: readonly { id: string }[], relativeFilePath: string): Diagnostic[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { id } of records) {
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return [...duplicates].map((id) =>
    toDiagnostic(
      problem('duplicate-id', null, `Two records in the file have the id ${id}.`, id),
      relativeFilePath,
      null,
    ),
  );
}

export function buildRecords(extraction: Extraction, parsed: ParsedFile, options: RecordOptions): FileRecords {
  return new RecordBuilder(parsed, options).build(extraction);
}
