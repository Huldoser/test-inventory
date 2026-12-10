import { checkInventory } from './inventory-input.ts';
import { OptionsError } from './options.ts';
import type { ChangeKind, CloneGroup, Inventory, InventoryDiff, MatchMethod, TestChange, TestRecord } from './types.ts';
import { toolVersion } from './version.ts';

export type { ChangeKind, CloneGroup, InventoryDiff, MatchMethod, TestChange } from './types.ts';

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

function specificAssertions(test: TestRecord): number {
  return test.assertionCount - test.weakAssertionCount - test.vacuousAssertionCount;
}

function assertionsWeakened(before: TestRecord, after: TestRecord): boolean {
  if (before.assertionCount > 0 && after.assertionCount === 0) return true;
  if (after.vacuousAssertionCount > before.vacuousAssertionCount) return true;
  return after.weakAssertionCount > before.weakAssertionCount && specificAssertions(after) < specificAssertions(before);
}

function kindsOf(
  before: TestRecord,
  after: TestRecord,
  fields: (keyof TestRecord)[],
  hashesComparable: boolean,
): ChangeKind[] {
  const kinds: ChangeKind[] = [];
  if (fields.includes('relativeFilePath')) kinds.push('moved');
  if (before.title !== after.title || stable(before.suitePath) !== stable(after.suitePath)) kinds.push('renamed');
  if (fields.includes('bodyHash')) kinds.push('bodyChanged');
  if (fields.includes('dependencyHash') || fields.includes('dependencyGlobs')) kinds.push('dependenciesChanged');
  const disabled = (test: TestRecord) => ['skip', 'fixme', 'todo'].includes(test.state);
  const runnable = (test: TestRecord) => ['active', 'expectedToFail'].includes(test.state);
  const disabledUnderDifferentConditions =
    before.isConditional !== after.isConditional && disabled(before) && disabled(after);
  if ((runnable(before) && disabled(after)) || (disabledUnderDifferentConditions && !after.isConditional)) {
    kinds.push('newlySkipped');
  }
  if ((disabled(before) && runnable(after)) || (disabledUnderDifferentConditions && after.isConditional)) {
    kinds.push('reEnabled');
  }
  if (fields.includes('state')) kinds.push('stateChanged');
  if (fields.includes('tags')) kinds.push('tagsChanged');
  if (hashesComparable && assertionsWeakened(before, after)) kinds.push('assertionsWeakened');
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
  const hashesComparable = before.tool.version === after.tool.version;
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
  for (const { before, after, match } of pairs) {
    const changedFields = changed(before, after, hashesComparable);
    const kinds = kindsOf(before, after, changedFields, hashesComparable);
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
    clones: { before: clones(before), after: clones(after) },
    warnings: [
      ...(!hashesComparable
        ? [
            'Tool versions differ: hash comparisons and rename matching are disabled. Scan both revisions with one test-inventory version.',
          ]
        : []),
      ...([before, after].some((inventory) => inventory.diagnostics.some((diagnostic) => diagnostic.level === 'error'))
        ? ['At least one scan has errors; missing tests may appear as additions or removals. Check its diagnostics.']
        : []),
    ],
  };
}
