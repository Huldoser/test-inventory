import { SCAN_ERRORS } from './diff.ts';
import { assertionsWeakened, isDisabled, isWholeValueAssertion, without } from './assertion-diff.ts';
import type { GuardrailChange, InventoryDiff, TestChange, TestRecord, WorkspaceDiff } from './types.ts';

/** Categories of findings in an `InventoryDiff` or `WorkspaceDiff` that `diff --fail-on` can gate on, besides `any`. */
export type DiffFindingCategory =
  | 'focused'
  | 'newly-skipped'
  | 'removed'
  | 'assertions-weakened'
  | 'vacuous'
  | 'unawaited'
  | 'ineffective'
  | 'expected-to-fail'
  | 'retries-raised'
  | 'fixed-waits'
  | 'empty'
  | 'no-assertions'
  | 'uncollected'
  | 'incomplete'
  | 'guardrails';

/** One change between two revisions that can hide a failure, as `diff --fail-on` counts it. */
export interface DiffFinding {
  category: DiffFindingCategory;
  relativeFilePath: string;
  lineStart: number | null;
  /** The test's full name; null for a finding about a file, a config, a script or a workflow. */
  fullName: string | null;
  message: string;
}

/** What only the revisions themselves can tell, which `diffGit()` and `diffWorkspaceGit()` return with the diff. */
export interface DiffFindingsOptions {
  /** Files deleted between the revisions: removing the tests of deleted code isn't a finding. */
  deletedFiles?: readonly string[];
}

/** The tests of one file that a diff touches, and what they check now and didn't before. */
interface FileChanges {
  changes: TestChange[];
  gained: string[];
  has: Set<string>;
  /** How many more tests run, and how many more specific assertions they make, than before. */
  tests: number;
  assertions: number;
  /** Whether a test became a table or a loop, which can stand for several tests written out. */
  tabulated: boolean;
}

function byFile(changes: readonly TestChange[]): Map<string, FileChanges> {
  const files = new Map<string, FileChanges>();
  const at = (file: string) => {
    let found = files.get(file);
    if (!found) {
      found = { changes: [], gained: [], has: new Set(), tests: 0, assertions: 0, tabulated: false };
      files.set(file, found);
    }
    return found;
  };
  for (const change of changes) {
    const { before, after } = change;
    if (before && !isDisabled(before)) {
      const file = at(before.relativeFilePath);
      file.tests--;
      file.assertions -= before.specificAssertions.length;
    }
    if (after && !isDisabled(after)) {
      const file = at(after.relativeFilePath);
      file.changes.push(change);
      file.tests++;
      file.assertions += after.specificAssertions.length;
      file.gained.push(...without(after.specificAssertions, before?.specificAssertions ?? []));
      for (const assertion of after.specificAssertions) file.has.add(assertion);
      const repeats = (test: TestRecord | null) => test !== null && (test.isParameterized || test.isInLoop);
      file.tabulated ||= repeats(after) && !repeats(before) && after.specificAssertions.length > 0;
    }
  }
  return files;
}

/** Dependencies that say nothing about what a test is for: configs, and what only tests use. */
const NOT_TESTED =
  /(?:^|\/)(?:package\.json|tsconfig[^/]*\.json|bunfig\.toml|jasmine\.[^/]+|\.mocharc\.[^/]+)$|(?:^|\/)(?:__\w+__|tests?|specs?|e2e|cypress|fixtures)\//i;
const CONFIG_WORD = /^conf(?:ig)?$/i;
const BARREL = /(?:^|\/)(?:index|mod)\.[cm]?[jt]sx?$/i;

/** Whether a file is a config or only tests use it. The name is split, as a pattern for `*.config.*` can run slowly. */
function isNotTested(file: string): boolean {
  const parts = file.slice(file.lastIndexOf('/') + 1).split('.');
  return NOT_TESTED.test(file) || parts.slice(1, -1).some((part) => CONFIG_WORD.test(part));
}

/** What a file's name says it is about: `fees` for `fees.test.ts`, `fees.ts` and `fees/index.ts`. */
function subjectOf(file: string): string {
  const [name, folder] = file.split('/').reverse();
  return (BARREL.test(file) && folder ? folder : name)
    .replace(/\.[cm]?[jt]sx?$/i, '')
    .replace(/[._-](?:test|spec|cy|e2e)$|^test-/i, '')
    .toLowerCase();
}

/**
 * Whether the code a test was for is gone. A test depends on all its imports lead to, so one deleted file among them
 * isn't enough: it must be the one the test file is named after, or else all of its code, barrels aside.
 */
function isTestedCodeDeleted(test: TestRecord, deleted: ReadonlySet<string>): boolean {
  const code = test.dependencies.filter((file) => file !== test.relativeFilePath && !isNotTested(file));
  const named = code.filter((file) => subjectOf(file) === subjectOf(test.relativeFilePath));
  const modules = code.filter((file) => !BARREL.test(file));
  const tested = [named, modules, code].find((files) => files.length > 0);
  return tested?.every((file) => deleted.has(file)) === true;
}

/** Whether other tests check what a removed one did, or the code it tested is gone. */
function isReplaced(
  test: TestRecord,
  files: ReadonlyMap<string, FileChanges>,
  added: ReadonlyMap<string, TestRecord[]>,
  deleted: ReadonlySet<string>,
): boolean {
  if (isDisabled(test)) return true;
  if (isTestedCodeDeleted(test, deleted)) return true;
  // The same test in another file, with a body that changed on the way.
  if (added.get(test.title)?.some((other) => !assertionsWeakened(test, other))) return true;
  const file = files.get(test.relativeFilePath) as FileChanges;
  if (file.tabulated) return true;
  const checks = test.specificAssertions;
  if (checks.length === 0) return file.tests >= 0 && file.assertions >= 0;
  if (file.gained.some(isWholeValueAssertion)) return true;
  return without(checks, file.gained).length < checks.length && checks.every((assertion) => file.has.has(assertion));
}

/** The removed tests in `diff` that no other test replaced and whose tested code was not deleted. */
export function unreplacedRemovals(diff: InventoryDiff, deleted: ReadonlySet<string>): Set<TestRecord> {
  const files = byFile(diff.changes);
  const added = new Map<string, TestRecord[]>();
  for (const { before, after } of diff.changes) {
    if (before === null && !isDisabled(after)) added.set(after.title, [...(added.get(after.title) ?? []), after]);
  }
  const unreplaced = new Set<TestRecord>();
  for (const { before, after } of diff.changes) {
    if (after === null && (!diff.hashesComparable || !isReplaced(before, files, added, deleted))) {
      unreplaced.add(before);
    }
  }
  return unreplaced;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function testFindings(diff: InventoryDiff, deleted: ReadonlySet<string>): DiffFinding[] {
  const findings: DiffFinding[] = [];
  const unreplaced = unreplacedRemovals(diff, deleted);
  for (const { kinds, before, after } of diff.changes) {
    const add = (category: DiffFindingCategory, message: string) => {
      const { relativeFilePath, lineStart, fullName } = after ?? before;
      findings.push({ category, relativeFilePath, lineStart, fullName, message });
    };
    if (after === null) {
      if (unreplaced.has(before)) {
        add('removed', 'The test was removed, and no other test checks what it did.');
      }
      continue;
    }
    if (after.isOnly && !before?.isOnly) add('focused', 'The test is focused with .only, so others may not run.');
    if (kinds.includes('newlySkipped')) add('newly-skipped', `The test no longer runs (${after.state}).`);
    if (kinds.includes('assertionsWeakened')) {
      const lost = without((before as TestRecord).specificAssertions, after.specificAssertions);
      const matchers = [...new Set(lost.map((item) => item.slice(0, item.lastIndexOf(':'))))].join(', ');
      add('assertions-weakened', `The test checks less than before${matchers ? ` (lost ${matchers})` : ''}.`);
    }
    // Versions that count differently would show as more of each.
    const more = (key: 'vacuousAssertionCount' | 'unawaitedAssertionCount' | 'ineffectiveAssertionCount') => {
      if (before === null) return after[key];
      return diff.hashesComparable ? after[key] - before[key] : 0;
    };
    const vacuous = more('vacuousAssertionCount');
    if (vacuous > 0) add('vacuous', `The test has ${plural(vacuous, 'new assertion')} that always pass.`);
    const unawaited = more('unawaitedAssertionCount');
    if (unawaited > 0) add('unawaited', `The test has ${plural(unawaited, 'new async assertion')} without await.`);
    const ineffective = more('ineffectiveAssertionCount');
    if (ineffective > 0) {
      const where = 'after a return, in a branch that never runs, or in a try that ignores the error';
      add('ineffective', `The test has ${plural(ineffective, 'new assertion')} that can't fail it: ${where}.`);
    }
    if (before !== null && after.state === 'expectedToFail' && before.state !== after.state) {
      add('expected-to-fail', 'The test is now expected to fail, so it passes while the code is broken.');
    }
    const retries = after.retries ?? 0;
    if (before?.retriesConfigText === null && retries > (before.retries ?? 0)) {
      add('retries-raised', `The test's retries went from ${before.retries ?? 0} to ${retries}.`);
    }
    if (
      after.fixedWaits &&
      (after.fixedWaits.perTestMs > (before?.fixedWaits?.perTestMs ?? 0) ||
        (after.fixedWaits.hasNonLiteral && !before?.fixedWaits?.hasNonLiteral))
    ) {
      add('fixed-waits', 'The test has a new or longer fixed wait.');
    }
    if (!before && after.state === 'active' && !after.isTypeTest && !after.isBenchmark) {
      if (after.hasEmptyBody) add('empty', 'The new test has an empty body.');
      else if (after.assertionCount === 0 && after.hasAssertionCall === false) {
        add('no-assertions', 'The new test has no assertions.');
      }
    }
  }
  for (const { relativeFilePath, lineStart, fullName, detail } of diff.sharedHookWaits) {
    findings.push({
      category: 'fixed-waits',
      relativeFilePath,
      lineStart,
      fullName,
      message: `Shared hook has a new or longer fixed wait (${detail}).`,
    });
  }
  return findings;
}

function guardrailFindings({ kind, relativeFilePath, lineStart, message }: GuardrailChange): DiffFinding[] {
  const categories: DiffFindingCategory[] = kind === 'file-excluded' ? ['uncollected', 'guardrails'] : ['guardrails'];
  return categories.map((category) => ({ category, relativeFilePath, lineStart, fullName: null, message }));
}

/**
 * The changes in a diff that can hide a failure, in the order the diff lists them, tests first. A removed test is one
 * only when no other test checks what it did.
 */
export function gateFindings(diff: InventoryDiff | WorkspaceDiff, options: DiffFindingsOptions = {}): DiffFinding[] {
  const deleted = new Set(options.deletedFiles);
  const diffs = 'diffs' in diff ? diff.diffs : [diff];
  return [...diffs.flatMap((entry) => testFindings(entry, deleted)), ...diff.guardrails.flatMap(guardrailFindings)];
}

export function incompleteWarnings(diff: InventoryDiff | WorkspaceDiff): string[] {
  const selection = diff.warnings.filter((warning) => warning.startsWith('Selection unknown ('));
  return selection.length ? selection : diff.warnings.filter((warning) => warning === SCAN_ERRORS);
}

/** Lists one incident for each excluded file. All applicable gate categories remain selectable. */
export function diffFindings(diff: InventoryDiff | WorkspaceDiff, options: DiffFindingsOptions = {}): DiffFinding[] {
  const found = gateFindings(diff, options);
  const excluded = new Set(found.filter((f) => f.category === 'uncollected').map((f) => f.relativeFilePath));
  const counts = new Map<string, number>();
  for (const f of found)
    if (f.category === 'removed') counts.set(f.relativeFilePath, (counts.get(f.relativeFilePath) ?? 0) + 1);
  return found
    .filter(
      (f) =>
        !excluded.has(f.relativeFilePath) ||
        !(
          f.category === 'removed' ||
          (f.category === 'guardrails' &&
            diff.guardrails.some((item) => item.kind === 'file-excluded' && item.message === f.message))
        ),
    )
    .map((f) => {
      const count = counts.get(f.relativeFilePath);
      return f.category === 'uncollected' && count
        ? { ...f, message: `${f.message} ${plural(count, 'test')} affected.` }
        : f;
    });
}
