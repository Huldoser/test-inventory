import { assertionsWeakened, isDisabled, without } from './assertion-diff.ts';
import { diffInventoryGuardrails } from './guardrails.ts';
import { checkInventory, checkWorkspaceInventory } from './inventory-input.ts';
import { FRAMEWORKS, majorMinor, OptionsError } from './options.ts';
import { summarize } from './summary.ts';
import type {
  ChangeKind,
  CloneGroup,
  Framework,
  Inventory,
  InventoryDiff,
  MatchMethod,
  TestChange,
  TestRecord,
  WorkspaceDiff,
  WorkspaceInventory,
} from './types.ts';
import { toolVersion } from './version.ts';

export type {
  ChangeKind,
  CloneGroup,
  GuardrailChange,
  GuardrailKind,
  InventoryDiff,
  MatchMethod,
  TestChange,
  WorkspaceDiff,
} from './types.ts';

export const SCAN_ERRORS =
  'At least one scan has errors; missing tests may appear as additions or removals. Check its diagnostics.';

function increasedWaits(before: Inventory, after: Inventory): InventoryDiff['sharedHookWaits'] {
  const previous = new Map(before.files.map((file) => [file.relativeFilePath, file.sharedHookWaits]));
  return after.files.flatMap((file) => {
    const old = previous.get(file.relativeFilePath);
    if (old === null || !file.sharedHookWaits) return [];
    const byId = new Map(old?.map((hook) => [hook.id, hook]));
    return file.sharedHookWaits.filter((hook) => {
      const was = byId.get(hook.id);
      return hook.ms > (was?.ms ?? 0) || (hook.hasNonLiteral && !was?.hasNonLiteral);
    });
  });
}

const KINDS: ChangeKind[] = [
  'added',
  'removed',
  'moved',
  'renamed',
  'bodyChanged',
  'dependenciesChanged',
  'newlySkipped',
  'reEnabled',
  'stateChanged',
  'tagsChanged',
  'assertionsWeakened',
  'metadataChanged',
];
const LOCATION = new Set([
  'id',
  'lineStart',
  'lineEnd',
  'columnStart',
  'columnEnd',
  'declaredAt',
  'stateLine',
  'suiteId',
  'parentTestId',
  'fileName',
  // Where code the scan can't follow is; whether there is any shows in hasUnfollowedDependencies.
  'unfollowedDependencies',
]);
const CLASSIFIED = new Set([
  'relativeFilePath',
  'title',
  'titleWithoutTags',
  'fullName',
  'suitePath',
  'bodyHash',
  'dependencyHash',
  'dependencyGlobs',
  'state',
  'tags',
  'isActive',
  'isSkipped',
  'isFixme',
  'isTodo',
  'isExpectedToFail',
  'isNotLoaded',
  // It follows the body and the helpers it calls, which have kinds of their own.
  'specificAssertions',
]);

/** Stable object-key order makes saved JSON comparisons independent of how a client serialized objects. */
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)));
  });
}

function groups(tests: Iterable<TestRecord>, keyOf: (test: TestRecord) => string | null): Map<string, TestRecord[]> {
  const found = new Map<string, TestRecord[]>();
  for (const test of tests) {
    const key = keyOf(test);
    if (key === null) continue;
    const group = found.get(key) ?? [];
    group.push(test);
    found.set(key, group);
  }
  return found;
}

function clones(inventory: Inventory): CloneGroup[] {
  return [...groups(inventory.tests, (test) => test.bodyHash)]
    .filter(([, tests]) => tests.length > 1)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([bodyHash, tests]) => ({ bodyHash, testIds: tests.map((test) => test.id).sort() }));
}

function changed(before: TestRecord, after: TestRecord, hashesComparable: boolean): (keyof TestRecord)[] {
  return ([...new Set([...Object.keys(before), ...Object.keys(after)])] as (keyof TestRecord)[])
    .filter((key) => {
      if (
        LOCATION.has(key) ||
        (!hashesComparable &&
          [
            'bodyHash',
            'dependencyHash',
            'fixedWaits',
            'assertionCount',
            'weakAssertionCount',
            'vacuousAssertionCount',
            'unawaitedAssertionCount',
            'ineffectiveAssertionCount',
            'specificAssertions',
          ].includes(key))
      )
        return false;
      if ((key === 'hasAssertionCall' || key === 'fixedWaits') && (before[key] === null || after[key] === null))
        return false;
      if (key === 'tags') return stable([...before.tags].sort()) !== stable([...after.tags].sort());
      if (key === 'annotations' || key === 'steps') {
        const content = (test: TestRecord) =>
          test[key].map((item) => Object.fromEntries(Object.entries(item).filter(([name]) => name !== 'lineStart')));
        return stable(content(before)) !== stable(content(after));
      }
      return stable(before[key]) !== stable(after[key]);
    })
    .sort();
}

/**
 * Versions at or above `0.21.0` with a standard `x.y.z` release tag share the same canonical AST/dependency hash format,
 * until a future epoch is added here, so patch/minor upgrades keep rename and assertion diffing active. In 0.20 a
 * describe's title was part of `dependencyHash`. Versions 0.18 and 0.19 share theirs, without `specificAssertions`.
 */
function hashGeneration(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return `exact:${version}`;
  const [, majorText, minorText] = match;
  const parsed = majorMinor(`${majorText}.${minorText}`);
  if (parsed && (parsed[0] > 0 || parsed[1] >= 21)) return 'epoch:0.21';
  if (parsed?.[1] === 20) return 'epoch:0.20';
  if (parsed && parsed[1] >= 18) return 'epoch:0.18';
  return `exact:${version}`;
}

function areHashesComparable(beforeVersion: string, afterVersion: string): boolean {
  return beforeVersion === afterVersion || hashGeneration(beforeVersion) === hashGeneration(afterVersion);
}

/** What the tests of each file check now and didn't before, leaving out tests that don't run. */
function newAssertions(
  pairs: readonly { before: TestRecord; after: TestRecord }[],
  added: Iterable<TestRecord>,
): Map<string, string[]> {
  const byFile = new Map<string, string[]>();
  const add = (after: TestRecord, before: readonly string[]) => {
    if (isDisabled(after)) return;
    const found = without(after.specificAssertions, before);
    byFile.set(after.relativeFilePath, [...(byFile.get(after.relativeFilePath) ?? []), ...found]);
  };
  for (const { before, after } of pairs) add(after, before.specificAssertions);
  for (const test of added) add(test, []);
  return byFile;
}

function kindsOf(
  before: TestRecord,
  after: TestRecord,
  fields: (keyof TestRecord)[],
  hashesComparable: boolean,
  moved: string[] | undefined,
): ChangeKind[] {
  const kinds: ChangeKind[] = [];
  if (fields.includes('relativeFilePath')) kinds.push('moved');
  if (before.title !== after.title || stable(before.suitePath) !== stable(after.suitePath)) kinds.push('renamed');
  if (fields.includes('bodyHash')) kinds.push('bodyChanged');
  if (fields.includes('dependencyHash') || fields.includes('dependencyGlobs')) kinds.push('dependenciesChanged');
  const runnable = (test: TestRecord) => ['active', 'expectedToFail'].includes(test.state);
  const disabledUnderDifferentConditions =
    before.isConditional !== after.isConditional && isDisabled(before) && isDisabled(after);
  if ((runnable(before) && isDisabled(after)) || (disabledUnderDifferentConditions && !after.isConditional)) {
    kinds.push('newlySkipped');
  }
  if ((isDisabled(before) && runnable(after)) || (disabledUnderDifferentConditions && after.isConditional)) {
    kinds.push('reEnabled');
  }
  if (fields.includes('state')) kinds.push('stateChanged');
  if (fields.includes('tags')) kinds.push('tagsChanged');
  if (hashesComparable && assertionsWeakened(before, after, moved)) kinds.push('assertionsWeakened');
  if (fields.some((field) => !CLASSIFIED.has(field))) kinds.push('metadataChanged');
  return kinds;
}

/**
 * Compares complete inventories without mutating them. Match ids first, then mutually unique body hashes, narrowing
 * ambiguous hashes by file, suite and dependencies. Remaining ambiguities stay additions and removals. Hashes from
 * different tool versions are not compared; scan both revisions with one version for rename and body detection.
 */
export function diffInventories(before: Inventory, after: Inventory): InventoryDiff {
  before = checkInventory(before, 'before');
  after = checkInventory(after, 'after');
  if (before.framework !== after.framework)
    throw new OptionsError(
      'before and after must use the same framework. Scan both revisions with the same --framework.',
    );
  const hashesComparable = areHashesComparable(before.tool.version, after.tool.version);
  const left = new Set(before.tests);
  const right = new Set(after.tests);
  const pairs: { before: TestRecord; after: TestRecord; match: MatchMethod }[] = [];
  const pair = (method: MatchMethod, keyOf: (test: TestRecord) => string | null) => {
    const old = groups(left, keyOf);
    const next = groups(right, keyOf);
    for (const [key, tests] of old) {
      const other = next.get(key);
      if (tests.length !== 1 || other?.length !== 1) continue;
      pairs.push({ before: tests[0], after: other[0], match: method });
      left.delete(tests[0]);
      right.delete(other[0]);
    }
  };
  pair('id', (test) => test.id);
  if (hashesComparable) {
    pair('bodyHash', (test) => test.bodyHash);
    const withHash = (test: TestRecord, keys: unknown[]) =>
      test.bodyHash === null ? null : stable([test.bodyHash, ...keys]);
    pair('bodyHashAndFile', (test) => withHash(test, [test.relativeFilePath]));
    pair('bodyHashAndSuite', (test) => withHash(test, [test.relativeFilePath, test.suitePath]));
    pair('bodyHashAndDependencies', (test) =>
      withHash(test, [test.dependencies.filter((file) => file !== test.relativeFilePath)]),
    );
  }
  const summary = Object.fromEntries(
    [...KINDS, 'changed', 'unchanged'].map((kind) => [kind, 0]),
  ) as InventoryDiff['summary'];
  const changes: TestChange[] = [];
  const moved = newAssertions(pairs, right);
  for (const { before, after, match } of pairs) {
    const changedFields = changed(before, after, hashesComparable);
    const kinds = kindsOf(before, after, changedFields, hashesComparable, moved.get(after.relativeFilePath));
    if (kinds.length === 0) summary.unchanged++;
    else {
      summary.changed++;
      changes.push({ kinds, match, before, after, changedFields });
    }
  }
  for (const test of left)
    changes.push({ kinds: ['removed'], match: null, before: test, after: null, changedFields: [] });
  for (const test of right)
    changes.push({ kinds: ['added'], match: null, before: null, after: test, changedFields: [] });
  for (const change of changes) for (const kind of change.kinds) summary[kind]++;
  changes.sort((a, b) => {
    const key = (change: TestChange) => {
      const test = change.after ?? change.before;
      return stable([test.relativeFilePath, test.fullName, test.id, change.kinds]);
    };
    return key(a) < key(b) ? -1 : 1;
  });
  return {
    schemaVersion: 1,
    tool: { name: 'test-inventory', version: toolVersion },
    framework: before.framework,
    beforeToolVersion: before.tool.version,
    afterToolVersion: after.tool.version,
    hashesComparable,
    summary,
    changes,
    sharedHookWaits: increasedWaits(before, after),
    clones: { before: clones(before), after: clones(after) },
    guardrails: diffInventoryGuardrails(before, after),
    warnings: [
      ...(!hashesComparable
        ? [
            'Tool versions differ: hash comparisons and rename matching are disabled. Scan both revisions with one test-inventory version.',
          ]
        : []),
      ...([before, after].some((inventory) => inventory.diagnostics.some((diagnostic) => diagnostic.level === 'error'))
        ? [SCAN_ERRORS]
        : []),
    ],
  };
}

function emptyInventory(framework: Framework, version: string): Inventory {
  return {
    schemaVersion: 1,
    tool: { name: 'test-inventory', version },
    framework,
    frameworkVersion: null,
    summary: summarize(0, [], [], []),
    configs: [],
    files: [],
    suites: [],
    tests: [],
    diagnostics: [],
  };
}

/**
 * Compares two multi-runner workspace scans without mutating them. Runners present in only one revision are diffed
 * against an empty inventory for that runner so their tests appear as additions or removals.
 */
export function diffWorkspace(before: WorkspaceInventory, after: WorkspaceInventory): WorkspaceDiff {
  before = checkWorkspaceInventory(before, 'before');
  after = checkWorkspaceInventory(after, 'after');
  const beforeByFramework = new Map(before.inventories.map((inv) => [inv.framework, inv]));
  const afterByFramework = new Map(after.inventories.map((inv) => [inv.framework, inv]));
  const present = new Set<Framework>([...beforeByFramework.keys(), ...afterByFramework.keys()]);
  const frameworks = [
    ...FRAMEWORKS.filter((framework) => present.has(framework)),
    ...[...present].filter((framework) => !FRAMEWORKS.includes(framework)).sort(),
  ];
  const diffs = frameworks.map((framework) =>
    diffInventories(
      beforeByFramework.get(framework) ?? emptyInventory(framework, before.tool.version),
      afterByFramework.get(framework) ?? emptyInventory(framework, after.tool.version),
    ),
  );
  const summary = Object.fromEntries(
    [...KINDS, 'changed', 'unchanged'].map((kind) => [kind, 0]),
  ) as WorkspaceDiff['summary'];
  for (const diff of diffs) {
    for (const key of Object.keys(summary) as (keyof WorkspaceDiff['summary'])[]) {
      summary[key] += diff.summary[key];
    }
  }
  const hashesComparable =
    areHashesComparable(before.tool.version, after.tool.version) && diffs.every((diff) => diff.hashesComparable);
  const warnings = new Set<string>();
  if (!hashesComparable) {
    warnings.add(
      'Tool versions differ: hash comparisons and rename matching are disabled. Scan both revisions with one test-inventory version.',
    );
  }
  for (const diff of diffs) {
    for (const warning of diff.warnings) warnings.add(warning);
  }
  return {
    schemaVersion: 1,
    tool: { name: 'test-inventory', version: toolVersion },
    frameworks,
    beforeToolVersion: before.tool.version,
    afterToolVersion: after.tool.version,
    hashesComparable,
    summary,
    diffs,
    guardrails: diffInventoryGuardrails(before, after),
    warnings: [...warnings],
  };
}
