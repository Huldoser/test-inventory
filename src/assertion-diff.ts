import type { TestRecord } from './types.ts';

/** Matchers that check a whole value, so that one of them can stand for several checks of its parts. */
const WHOLE_VALUE = new Set([
  'toEqual',
  'toStrictEqual',
  'toMatchObject',
  'toMatchSnapshot',
  'toMatchInlineSnapshot',
  'toMatchFileSnapshot',
  'toMatchAriaSnapshot',
  'toHaveScreenshot',
  'toHaveBeenCalledWith',
  'toHaveBeenLastCalledWith',
  'toHaveBeenNthCalledWith',
  'deepEqual',
  'deepStrictEqual',
  'partialDeepStrictEqual',
  'eql',
  'deep.equal',
  'snapshot',
]);

/** The items of a list that another doesn't have, each as many times as it is missing there. */
export function without(items: readonly string[], others: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const item of others) left.set(item, (left.get(item) ?? 0) + 1);
  return items.filter((item) => {
    const count = left.get(item) ?? 0;
    left.set(item, count - 1);
    return count <= 0;
  });
}

/** Whether an assertion fingerprint uses a whole-value matcher such as `toEqual` or `toMatchSnapshot`. */
export function isWholeValueAssertion(assertion: string): boolean {
  const matcher = assertion.slice(0, assertion.lastIndexOf(':')).replace(/^each\./, '');
  return WHOLE_VALUE.has(matcher.replace(/^.*?\bto\./, ''));
}

/** Whether one assertion can replace several: it checks a whole value, runs in a loop, or is a helper's. */
function standsForSeveral(assertion: string): boolean {
  const matcher = assertion.slice(0, assertion.lastIndexOf(':'));
  return matcher.startsWith('each.') || matcher.endsWith('()') || isWholeValueAssertion(assertion);
}

export function isDisabled(test: TestRecord): boolean {
  return test.state === 'skip' || test.state === 'fixme' || test.state === 'todo';
}

/**
 * Whether a test checks less than it did. `moved` holds what other tests of its file check now and didn't before; what
 * the test lost to them is taken out of it, so that splitting or merging tests isn't a loss, but only once.
 */
export function assertionsWeakened(before: TestRecord, after: TestRecord, moved: string[] = []): boolean {
  if (after.vacuousAssertionCount > before.vacuousAssertionCount) return true;
  if (after.unawaitedAssertionCount > before.unawaitedAssertionCount) return true;
  if (after.ineffectiveAssertionCount > before.ineffectiveAssertionCount) return true;
  const had = before.specificAssertions;
  const has = after.specificAssertions;
  if (before.assertionCount > 0 && after.assertionCount === 0 && has.length === 0) return true;
  const gone = without(had, has);
  const lost = without(gone, moved);
  for (const assertion of without(gone, lost)) moved.splice(moved.indexOf(assertion), 1);
  const gained = without(has, had);
  if (gained.length >= lost.length || gained.some(standsForSeveral)) return false;
  return gained.length === 0 || has.length * 2 <= had.length || after.weakAssertionCount > before.weakAssertionCount;
}
