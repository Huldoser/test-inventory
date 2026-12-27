import type { CallExpression, Expression, IdentifierReference, MemberExpression, Node } from 'oxc-parser';
import { childNodes, isFunctionNode, propertyName, unwrap, type FunctionNode } from './ast.ts';
import { moduleBinding } from './frameworks/bindings.ts';
import type { Framework } from './types.ts';
import type { Values } from './values.ts';

const ASSERTION_MODULES = new Set([
  'vitest',
  '@jest/globals',
  '@playwright/test',
  'playwright/test',
  'bun:test',
  'chai',
]);
const EXPECT_META = new Set(['hasAssertions', 'assertions']);
const NODE_ASYNC_METHODS = new Set(['rejects', 'doesNotReject']);
const PLAYWRIGHT_ASYNC_MATCHERS = new Set([
  'toBeAttached',
  'toBeChecked',
  'toBeDisabled',
  'toBeEditable',
  'toBeEmpty',
  'toBeEnabled',
  'toBeFocused',
  'toBeHidden',
  'toBeInViewport',
  'toBeOK',
  'toBeVisible',
  'toContainClass',
  'toContainText',
  'toHaveAccessibleDescription',
  'toHaveAccessibleErrorMessage',
  'toHaveAccessibleName',
  'toHaveAttribute',
  'toHaveClass',
  'toHaveCount',
  'toHaveCSS',
  'toHaveId',
  'toHaveJSProperty',
  'toHaveRole',
  'toHaveScreenshot',
  'toHaveText',
  'toHaveTitle',
  'toHaveURL',
  'toHaveValue',
  'toHaveValues',
  'toMatchAriaSnapshot',
  'toPass',
]);
const WDIO_ASYNC_MATCHERS = new Set([
  'toBeDisplayed',
  'toBeDisplayedInViewport',
  'toBeExisting',
  'toExist',
  'toBePresent',
  'toBeClickable',
  'toBeEnabled',
  'toBeDisabled',
  'toBeFocused',
  'toBeSelected',
  'toBeChecked',
  'toHaveAttribute',
  'toHaveAttributeContaining',
  'toHaveAttr',
  'toHaveAttrContaining',
  'toHaveChildren',
  'toHaveElementClass',
  'toHaveElementClassContaining',
  'toHaveElementProperty',
  'toHaveElementPropertyContaining',
  'toHaveHref',
  'toHaveHrefContaining',
  'toHaveLink',
  'toHaveLinkContaining',
  'toHaveId',
  'toHaveText',
  'toHaveTextContaining',
  'toHaveValue',
  'toHaveValueContaining',
  'toHaveStyle',
  'toHaveSize',
  'toHaveHTML',
  'toHaveHTMLContaining',
  'toHaveTitle',
  'toHaveTitleContaining',
  'toHaveUrl',
  'toHaveUrlContaining',
  'toHaveClipboardText',
  'toHaveComputedLabel',
  'toHaveComputedRole',
  'toBeElementsArrayOfSize',
]);
const VITEST_ASYNC_MATCHERS = new Set(['toMatchFileSnapshot']);

// Chai's assert interface is also exported by Vitest. Project extensions and Function methods are opaque.
const CHAI_METHODS = new Set(
  `Throw approximately changes changesButNotBy changesBy closeTo containSubset containsAllDeepKeys
containsAllKeys containsSubset decreases decreasesButNotBy decreasesBy deepEqual deepInclude
deepNestedInclude deepNestedPropertyVal deepOwnInclude deepOwnPropertyVal deepPropertyVal deepStrictEqual
doesNotChange doesNotContainSubset doesNotDecrease doesNotDecreaseBy doesNotHaveAllDeepKeys
doesNotHaveAllKeys doesNotHaveAnyDeepKeys doesNotHaveAnyKeys doesNotIncrease doesNotThrow empty equal
exists extensible fail frozen hasAllDeepKeys hasAllKeys hasAnyDeepKeys hasAnyKeys ifError include
includeDeepMembers includeDeepOrderedMembers includeMembers includeOrderedMembers increases
increasesButNotBy increasesBy instanceOf isAbove isArray isAtLeast isAtMost isBelow isBoolean isCallable
isDefined isEmpty isExtensible isFalse isFinite isFrozen isFunction isIterable isNaN isNotArray
isNotBoolean isNotCallable isNotEmpty isNotExtensible isNotFalse isNotFrozen isNotFunction isNotNaN
isNotNull isNotNumber isNotNumeric isNotObject isNotOk isNotSealed isNotString isNotTrue isNull isNumber
isNumeric isObject isOk isSealed isString isTrue isUndefined lengthOf match nestedInclude nestedProperty
nestedPropertyVal notDeepEqual notDeepInclude notDeepNestedInclude notDeepNestedPropertyVal
notDeepOwnInclude notDeepOwnPropertyVal notDeepPropertyVal notEmpty notEqual notExists notExtensible
notFrozen notInclude notIncludeDeepMembers notIncludeDeepOrderedMembers notIncludeMembers
notIncludeOrderedMembers notInstanceOf notMatch notNestedInclude notNestedProperty notNestedPropertyVal
notOk notOwnInclude notOwnProperty notOwnPropertyVal notProperty notPropertyVal notSameDeepMembers
notSameDeepOrderedMembers notSameMembers notSameOrderedMembers notSealed notStrictEqual notTypeOf ok
oneOf operator ownInclude ownProperty ownPropertyVal property propertyVal sameDeepMembers
sameDeepOrderedMembers sameMembers sameOrderedMembers sealed strictEqual throw throws typeOf
`.split(/\s+/),
);

const NODE_ASSERT = new Set(['node:assert', 'assert', 'node:assert/strict', 'assert/strict']);
const NODE_METHODS = new Set([
  'ok',
  'fail',
  'strictEqual',
  'notStrictEqual',
  'deepStrictEqual',
  'notDeepStrictEqual',
  'equal',
  'notEqual',
  'deepEqual',
  'notDeepEqual',
  'partialDeepStrictEqual',
  'match',
  'doesNotMatch',
  'throws',
  'doesNotThrow',
  'rejects',
  'doesNotReject',
  'ifError',
]);

const EQUALITY_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual', 'equal', 'eql', 'eq']);
const ASSERT_EQUAL = new Set(['strictEqual', 'equal', 'deepEqual', 'deepStrictEqual']);
const ASSERT_NOT_EQUAL = new Set(['notStrictEqual', 'notEqual', 'notDeepEqual', 'notDeepStrictEqual']);
const WEAK_POSITIVE_MATCHERS = new Set(['toBeDefined', 'toBeTruthy', 'toBeFalsy', 'toBeInstanceOf', 'toBeTypeOf']);
const WEAK_NEGATED_MATCHERS = new Set(['toBeNull', 'toBeUndefined', 'toBeFalsy', 'toBeNaN']);
const WEAK_CHAI_METHODS = new Set([
  'exists',
  'isDefined',
  'isOk',
  'isNotNull',
  'isNotUndefined',
  'isNotEmpty',
  'instanceOf',
  'typeOf',
]);
const THROW_MATCHERS = new Set(['toThrow', 'toThrowError', 'throw', 'throws', 'Throw']);
const THROW_METHODS = new Set(['throws', 'throw', 'Throw', 'rejects']);
const EXPECT_CALLS = new Set<Target>(['expect', 'expectAsync', 'expectCall', 'expectPoll', 'expectElement']);
const CHAI_CHAIN = new Set([
  'to',
  'be',
  'been',
  'is',
  'that',
  'which',
  'and',
  'has',
  'have',
  'with',
  'at',
  'of',
  'same',
  'but',
  'does',
  'still',
  'also',
  'deep',
  'nested',
  'own',
  'ordered',
  'any',
  'all',
]);
const CHAIN_MODIFIERS = new Set([...CHAI_CHAIN, 'not', 'resolves', 'rejects', 'eventually']);

/** Wrappers that change an expression's type or parenthesization without changing the underlying assertion. */
export const TRANSPARENT_WRAPPERS = new Set<Node['type']>([
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'ChainExpression',
]);
const COMPARISON_OPS = new Set(['===', '!==', '==', '!=', '<', '<=', '>', '>=', 'in', 'instanceof']);

type Target =
  | 'namespace'
  | 'nodeNamespace'
  | 'nodeAssert'
  | 'assert'
  | 'expect'
  | 'expectAsync'
  | 'expectCall'
  | 'expectPoll'
  | 'expectElement'
  | 'expectMeta'
  | 'nodeMethod'
  | 'chaiMethod'
  | null;

type Primitive = string | number | boolean | null | undefined;
type LiteralResult = { ok: true; value: Primitive } | { ok: false };

export interface AssertionClassification {
  count: number;
  weak: number;
  vacuous: number;
}

const NONE: AssertionClassification = { count: 0, weak: 0, vacuous: 0 };

function runnerExport(name: string): Target {
  return name === 'assert' || name === 'expect' ? name : null;
}

function isConfiguredExpect(
  expression: Expression,
  values: Values,
  scopes: readonly Node[],
  extraPackages?: ReadonlySet<string>,
): boolean {
  const node = unwrap(expression);
  if (node.type !== 'CallExpression') return false;
  const callee = unwrap(node.callee);
  return (
    callee.type === 'MemberExpression' &&
    propertyName(callee) === 'configure' &&
    unwrap(callee.object).type === 'Identifier' &&
    assertionTarget(callee.object, values, scopes, extraPackages) === 'expect'
  );
}

function assertionTarget(
  expression: Expression,
  values: Values,
  scopes: readonly Node[],
  extraPackages?: ReadonlySet<string>,
): Target {
  const node = unwrap(expression);
  if (node.type === 'Identifier') {
    const binding = moduleBinding(node.name, values, scopes);
    if (binding === null) {
      const declaration = values.declarationOf(node.name, scopes);
      if (!declaration || isFunctionNode(declaration)) {
        return node.name === 'expect' ? 'expect' : node.name === 'expectAsync' ? 'expectAsync' : null;
      }
      return declaration.type === 'VariableDeclarator' &&
        declaration.init !== null &&
        isConfiguredExpect(declaration.init, values, scopes, extraPackages)
        ? 'expect'
        : null;
    }
    const { source, imported } = binding;
    if (NODE_ASSERT.has(source)) {
      if (imported === null) return 'nodeNamespace';
      if (imported === 'default' || imported === 'strict') return 'nodeAssert';
      return NODE_METHODS.has(imported) ? 'nodeMethod' : null;
    }
    if (!ASSERTION_MODULES.has(source) && !extraPackages?.has(source)) return null;
    return imported === null ? 'namespace' : runnerExport(imported);
  }
  if (isConfiguredExpect(node, values, scopes, extraPackages)) return 'expect';
  if (node.type !== 'MemberExpression') return null;
  const base = assertionTarget(node.object, values, scopes, extraPackages);
  const key = propertyName(node);
  if (key === null) return null;
  if (base === 'namespace') return runnerExport(key);
  if (base === 'nodeNamespace' || base === 'nodeAssert') {
    if (key === 'strict' || (base === 'nodeNamespace' && key === 'default')) return 'nodeAssert';
    return NODE_METHODS.has(key) ? 'nodeMethod' : null;
  }
  if (base === 'assert' && CHAI_METHODS.has(key)) return 'chaiMethod';
  if (base === 'expect') {
    if (key === 'poll') return 'expectPoll';
    if (key === 'element') return 'expectElement';
    if (key === 'soft') return 'expectCall';
    if (EXPECT_META.has(key)) return 'expectMeta';
  }
  return null;
}

function classifyTarget(
  expression: Expression,
  values: Values,
  scopes: readonly Node[],
  extraPackages?: ReadonlySet<string>,
): Target {
  const direct = assertionTarget(expression, values, scopes, extraPackages);
  if (direct !== null) return direct;
  const node = unwrap(expression);
  if (node.type === 'Identifier' && node.name === 'expect') return 'expect';
  if (node.type === 'MemberExpression') {
    const base = unwrap(node.object);
    if (base.type === 'Identifier' && base.name === 'expect') {
      const key = propertyName(node);
      if (key === 'poll') return 'expectPoll';
      if (key === 'element') return 'expectElement';
      if (key === 'soft') return 'expectCall';
    }
  }
  return null;
}

function isCypressAssertion(call: CallExpression, values: Values, scopes: readonly Node[]): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return false;
  const method = propertyName(callee);
  if (method !== 'should' && method !== 'and') return false;
  let current: Expression = unwrap(callee.object);
  while (current.type === 'CallExpression' || current.type === 'MemberExpression') {
    current = unwrap(current.type === 'CallExpression' ? current.callee : current.object);
  }
  return current.type === 'Identifier' && current.name === 'cy' && !values.declarationOf('cy', scopes);
}

function readPrimitive(expression: Expression | undefined, values: Values, scopes: readonly Node[]): LiteralResult {
  if (!expression) return { ok: false };
  const node = unwrap(expression);
  if (node.type === 'Literal') {
    if (
      typeof node.value === 'string' ||
      typeof node.value === 'number' ||
      typeof node.value === 'boolean' ||
      node.value === null
    ) {
      return { ok: true, value: node.value };
    }
    return { ok: false };
  }
  if (node.type === 'Identifier' && !values.declarationOf(node.name, scopes)) {
    if (node.name === 'undefined') return { ok: true, value: undefined };
    if (node.name === 'NaN') return { ok: true, value: Number.NaN };
  }
  if (node.type === 'UnaryExpression' && (node.operator === '-' || node.operator === '+')) {
    const inner = readPrimitive(node.argument, values, scopes);
    if (inner.ok && typeof inner.value === 'number') {
      return { ok: true, value: node.operator === '-' ? -inner.value : inner.value };
    }
  }
  return { ok: false };
}

/** Pure identifier or non-computed static member chain, with no calls or side effects. */
function pureRef(expression: Expression | undefined): string | null {
  if (!expression) return null;
  const node = unwrap(expression);
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    const base = pureRef(node.object);
    return base === null ? null : `${base}.${node.property.name}`;
  }
  return null;
}

function argExpression(call: CallExpression, index: number): Expression | undefined {
  const arg = call.arguments.at(index);
  return arg && arg.type !== 'SpreadElement' ? arg : undefined;
}

function isVacuousExpect(
  matcher: string,
  negated: boolean,
  subject: Expression | undefined,
  expected: Expression | undefined,
  values: Values,
  scopes: readonly Node[],
): boolean {
  const left = readPrimitive(subject, values, scopes);
  if (EQUALITY_MATCHERS.has(matcher)) {
    const right = readPrimitive(expected, values, scopes);
    if (left.ok && right.ok) {
      const same = Object.is(left.value, right.value);
      return negated ? !same : same;
    }
    if (!negated) {
      const leftRef = pureRef(subject);
      return leftRef !== null && leftRef === pureRef(expected);
    }
    return false;
  }
  if (matcher === 'toBeCloseTo' && !negated) {
    const right = readPrimitive(expected, values, scopes);
    return (
      left.ok &&
      right.ok &&
      typeof left.value === 'number' &&
      typeof right.value === 'number' &&
      left.value === right.value
    );
  }
  if (!left.ok) return false;
  switch (matcher) {
    case 'toBeTruthy':
      return negated ? !left.value : Boolean(left.value);
    case 'toBeFalsy':
      return negated ? Boolean(left.value) : !left.value;
    case 'toBeDefined':
      return negated ? left.value === undefined : left.value !== undefined;
    case 'toBeUndefined':
      return negated ? left.value !== undefined : left.value === undefined;
    case 'toBeNull':
      return negated ? left.value !== null : left.value === null;
    default:
      return false;
  }
}

interface ExpectMatcherChain {
  baseTarget: 'expect' | 'expectAsync' | 'expectCall' | 'expectPoll' | 'expectElement';
  baseCall: CallExpression;
  matcher: string;
  negated: boolean;
  asyncModifier: boolean;
}

function readExpectMatcherChain(
  call: CallExpression,
  values: Values,
  scopes: readonly Node[],
  extraPackages?: ReadonlySet<string>,
): ExpectMatcherChain | null {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return null;
  const matcher = propertyName(callee);
  if (matcher === null) return null;
  let current: Expression = unwrap(callee.object);
  let negated = false;
  let asyncModifier = false;
  while (current.type === 'MemberExpression') {
    const mod = propertyName(current);
    if (mod === 'not') negated = !negated;
    else if (mod === 'resolves' || mod === 'rejects' || mod === 'eventually') asyncModifier = true;
    else if (mod === null || !CHAI_CHAIN.has(mod)) return null;
    current = unwrap(current.object);
  }
  if (current.type !== 'CallExpression' || current.optional) return null;
  const baseTarget = classifyTarget(current.callee, values, scopes, extraPackages);
  if (
    baseTarget !== 'expect' &&
    baseTarget !== 'expectAsync' &&
    baseTarget !== 'expectCall' &&
    baseTarget !== 'expectPoll' &&
    baseTarget !== 'expectElement'
  ) {
    return null;
  }
  return { baseTarget, baseCall: current, matcher, negated, asyncModifier };
}

function isEmptyObject(expression: Expression | undefined): boolean {
  const node = expression && unwrap(expression);
  return node?.type === 'ObjectExpression' && node.properties.length === 0;
}

function classifyExpectMatcher(
  call: CallExpression,
  values: Values,
  scopes: readonly Node[],
  extraPackages?: ReadonlySet<string>,
): AssertionClassification {
  const chain = readExpectMatcherChain(call, values, scopes, extraPackages);
  if (!chain) return NONE;
  const subject = argExpression(chain.baseCall, 0);
  const expected = argExpression(call, 0);
  if (
    !chain.asyncModifier &&
    chain.baseTarget !== 'expectAsync' &&
    chain.baseTarget !== 'expectPoll' &&
    chain.baseTarget !== 'expectElement' &&
    isVacuousExpect(chain.matcher, chain.negated, subject, expected, values, scopes)
  ) {
    return { count: 0, weak: 0, vacuous: 1 };
  }
  const weak = chain.negated
    ? WEAK_NEGATED_MATCHERS.has(chain.matcher)
    : WEAK_POSITIVE_MATCHERS.has(chain.matcher) ||
      // Any error at all passes `toThrow()`, and any object passes `toMatchObject({})`.
      (THROW_MATCHERS.has(chain.matcher) && call.arguments.length === 0) ||
      (chain.matcher === 'toMatchObject' && isEmptyObject(expected));
  return { count: 0, weak: weak ? 1 : 0, vacuous: 0 };
}

function classifyAssertCall(
  method: string | null,
  call: CallExpression,
  values: Values,
  scopes: readonly Node[],
): AssertionClassification {
  const first = argExpression(call, 0);
  const second = argExpression(call, 1);
  if (method === null || method === 'ok' || method === 'isOk') {
    const lit = readPrimitive(first, values, scopes);
    if (lit.ok && Boolean(lit.value)) return { count: 1, weak: 0, vacuous: 1 };
    const unwrapped = first ? unwrap(first) : null;
    const isComparison = unwrapped?.type === 'BinaryExpression' && COMPARISON_OPS.has(unwrapped.operator);
    return { count: 1, weak: isComparison ? 0 : 1, vacuous: 0 };
  }
  if (ASSERT_EQUAL.has(method)) {
    const left = readPrimitive(first, values, scopes);
    const right = readPrimitive(second, values, scopes);
    if (left.ok && right.ok && Object.is(left.value, right.value)) return { count: 1, weak: 0, vacuous: 1 };
    const leftRef = pureRef(first);
    if (leftRef !== null && leftRef === pureRef(second)) return { count: 1, weak: 0, vacuous: 1 };
    return { count: 1, weak: 0, vacuous: 0 };
  }
  if (ASSERT_NOT_EQUAL.has(method)) {
    const left = readPrimitive(first, values, scopes);
    const right = readPrimitive(second, values, scopes);
    if (left.ok && right.ok && !Object.is(left.value, right.value)) return { count: 1, weak: 0, vacuous: 1 };
    return { count: 1, weak: 0, vacuous: 0 };
  }
  const lit = readPrimitive(first, values, scopes);
  if (
    lit.ok &&
    ((method === 'isTrue' && lit.value === true) ||
      (method === 'isFalse' && lit.value === false) ||
      (method === 'isNull' && lit.value === null) ||
      (method === 'isUndefined' && lit.value === undefined) ||
      (method === 'isDefined' && lit.value !== undefined) ||
      (method === 'exists' && lit.value !== null && lit.value !== undefined) ||
      (method === 'isNotOk' && !lit.value))
  ) {
    return { count: 1, weak: 0, vacuous: 1 };
  }
  const weak = WEAK_CHAI_METHODS.has(method) || (THROW_METHODS.has(method) && call.arguments.length < 2);
  return { count: 1, weak: weak ? 1 : 0, vacuous: 0 };
}

function isCustomAssertionHelper(call: CallExpression, helpers?: ReadonlySet<string>): boolean {
  if (!helpers) return false;
  const callee = unwrap(call.callee);
  const ref = pureRef(callee);
  if (ref !== null && helpers.has(ref)) return true;
  if (callee.type === 'MemberExpression') {
    const prop = propertyName(callee);
    if (prop !== null && helpers.has(`*.${prop}`)) return true;
  }
  return false;
}

function assertMethodName(callee: Expression, values: Values, scopes: readonly Node[]): string | null {
  if (callee.type === 'MemberExpression') return propertyName(callee);
  return (moduleBinding((callee as IdentifierReference).name, values, scopes) as { imported: string }).imported;
}

const WEAK_CYPRESS_CHAINERS = new Set(['exist', 'be.ok', 'be.defined', 'not.be.null', 'not.be.undefined']);
const CHAI_PROPERTY_ASSERTIONS = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'ok', 'exist', 'defined']);

function classifyCypressAssertion(
  call: CallExpression,
  values: Values,
  scopes: readonly Node[],
): AssertionClassification {
  const first = readPrimitive(argExpression(call, 0), values, scopes);
  const weak = first.ok && typeof first.value === 'string' && WEAK_CYPRESS_CHAINERS.has(first.value) ? 1 : 0;
  return { count: 1, weak, vacuous: 0 };
}

/** What uses a value, past type wrappers and brackets, and the nodes around that, given those around the value. */
function useOf(around: readonly Node[]): { parent: Node | undefined; outer: readonly Node[] } {
  const at = around.findLastIndex((node) => !TRANSPARENT_WRAPPERS.has(node.type));
  return { parent: around.at(at), outer: around.slice(0, Math.max(at, 0)) };
}

/** Whether nothing uses a value: it is a statement, awaited or not, or what a `forEach` callback returns. */
function isDiscarded(around: readonly Node[]): boolean {
  const { parent, outer } = useOf(around);
  if (parent?.type === 'ExpressionStatement' || parent?.type === 'AwaitExpression') return true;
  if (parent?.type === 'UnaryExpression') return parent.operator === 'void';
  if (parent?.type !== 'ArrowFunctionExpression') return false;
  const call = useOf(outer).parent;
  const callee = call?.type === 'CallExpression' ? unwrap(call.callee) : null;
  return callee?.type === 'MemberExpression' && propertyName(callee) === 'forEach';
}

/**
 * Classifies a terminal Chai BDD property assertion such as `expect(true).to.be.true` or `expect(order).to.exist`, or
 * a chain that stops before its matcher, such as `expect(order).not` or `expect(order).to.be`, given the nodes around
 * it (`count` is 0 because the base `expect(...)` call already counted the assertion).
 */
export function classifyChaiPropertyAssertion(
  member: MemberExpression,
  around: readonly Node[],
  values: Values,
  scopes: readonly Node[],
  extraPackages?: ReadonlySet<string>,
): AssertionClassification {
  const { parent } = useOf(around);
  if (
    (parent?.type === 'MemberExpression' && unwrap(parent.object) === member) ||
    (parent?.type === 'CallExpression' && unwrap(parent.callee) === member)
  ) {
    return NONE;
  }
  const prop = propertyName(member);
  if (prop === null || (!CHAI_PROPERTY_ASSERTIONS.has(prop) && !CHAIN_MODIFIERS.has(prop))) return NONE;
  let current: Expression = unwrap(member.object);
  let negated = false;
  let asyncModifier = false;
  while (current.type === 'MemberExpression') {
    const mod = propertyName(current);
    if (mod === 'not') negated = !negated;
    else if (mod === 'resolves' || mod === 'rejects' || mod === 'eventually') asyncModifier = true;
    else if (mod === null || !CHAI_CHAIN.has(mod)) return NONE;
    current = unwrap(current.object);
  }
  if (current.type !== 'CallExpression' || current.optional) return NONE;
  const baseTarget = classifyTarget(current.callee, values, scopes, extraPackages);
  if (CHAIN_MODIFIERS.has(prop)) {
    // A chain kept for later may get its matcher there.
    return EXPECT_CALLS.has(baseTarget) && isDiscarded(around) ? { count: 0, weak: 0, vacuous: 1 } : NONE;
  }
  if (baseTarget !== 'expect' && baseTarget !== 'expectCall') return NONE;
  const subject = readPrimitive(argExpression(current, 0), values, scopes);
  if (!asyncModifier && subject.ok) {
    const val = subject.value;
    const holds =
      prop === 'true'
        ? val === true
        : prop === 'false'
          ? val === false
          : prop === 'null'
            ? val === null
            : prop === 'undefined'
              ? val === undefined
              : prop === 'NaN'
                ? Number.isNaN(val)
                : prop === 'ok'
                  ? Boolean(val)
                  : prop === 'exist'
                    ? val !== null && val !== undefined
                    : val !== undefined;
    if (negated ? !holds : holds) return { count: 0, weak: 0, vacuous: 1 };
  }
  const weak = negated
    ? prop === 'null' || prop === 'undefined' || prop === 'NaN'
    : prop === 'exist' || prop === 'ok' || prop === 'defined';
  return { count: 0, weak: weak ? 1 : 0, vacuous: 0 };
}

/** Classifies a single CallExpression inside a test body for assertion counts, weak matchers and vacuous checks. */
export function classifyAssertionCall(
  call: CallExpression,
  values: Values,
  scopes: readonly Node[],
  extraPackages?: ReadonlySet<string>,
  assertionHelpers?: ReadonlySet<string>,
  around: readonly Node[] = [],
): AssertionClassification {
  if (call.optional) return NONE;
  const api = classifyTarget(call.callee, values, scopes, extraPackages);
  if (EXPECT_CALLS.has(api)) {
    return { count: 1, weak: 0, vacuous: isDiscarded(around) ? 1 : 0 };
  }
  if (api === 'nodeAssert') return classifyAssertCall(null, call, values, scopes);
  if (api === 'nodeMethod' || api === 'chaiMethod') {
    return classifyAssertCall(assertMethodName(unwrap(call.callee), values, scopes), call, values, scopes);
  }
  if (isCypressAssertion(call, values, scopes)) {
    return classifyCypressAssertion(call, values, scopes);
  }
  if (isCustomAssertionHelper(call, assertionHelpers)) {
    return { count: 1, weak: 0, vacuous: 0 };
  }
  return classifyExpectMatcher(call, values, scopes, extraPackages);
}

/** Whether a call is `expect(value)` itself, or a form of it such as `expect.soft(value)`. */
export function isExpectCall(
  call: CallExpression,
  values: Values,
  scopes: readonly Node[],
  extraPackages?: ReadonlySet<string>,
): boolean {
  return EXPECT_CALLS.has(classifyTarget(call.callee, values, scopes, extraPackages));
}

/** Whether a call returns a promise from a recognized async assertion that must be awaited or returned. */
export function isAsyncAssertionCall(
  call: CallExpression,
  framework: Framework,
  values: Values,
  scopes: readonly Node[],
  extraPackages?: ReadonlySet<string>,
): boolean {
  const api = classifyTarget(call.callee, values, scopes, extraPackages);
  if (api === 'nodeMethod') {
    const method = assertMethodName(unwrap(call.callee), values, scopes);
    return method !== null && NODE_ASYNC_METHODS.has(method);
  }
  const chain = readExpectMatcherChain(call, values, scopes, extraPackages);
  if (!chain) return false;
  if (
    chain.asyncModifier ||
    chain.baseTarget === 'expectAsync' ||
    chain.baseTarget === 'expectPoll' ||
    chain.baseTarget === 'expectElement'
  ) {
    return true;
  }
  if (framework === 'playwright') return PLAYWRIGHT_ASYNC_MATCHERS.has(chain.matcher);
  if (framework === 'webdriverio') return WDIO_ASYNC_MATCHERS.has(chain.matcher);
  if (framework === 'vitest') return VITEST_ASYNC_MATCHERS.has(chain.matcher);
  return false;
}

/** A recognized assertion in the test body, an inspected body free of calls, or an opaque operation. */
export function bodyAssertion(
  fn: FunctionNode,
  values: Values,
  outer: readonly Node[],
  extraPackages?: ReadonlySet<string>,
  assertionHelpers?: ReadonlySet<string>,
): boolean | null {
  const scopes = [...outer, fn];

  function inspect(node: Node): boolean | null {
    switch (node.type) {
      case 'BlockStatement': {
        scopes.push(node);
        let found: boolean | null = false;
        for (const statement of node.body) {
          const next = inspect(statement);
          if (next !== false) found = next;
          if (found || statement.type === 'ReturnStatement' || statement.type === 'ThrowStatement') break;
        }
        scopes.pop();
        return found;
      }
      case 'CallExpression': {
        const api = assertionTarget(node.callee, values, scopes, extraPackages);
        if (
          !node.optional &&
          ((api !== null && api !== 'namespace' && api !== 'nodeNamespace') ||
            isCypressAssertion(node, values, scopes) ||
            isCustomAssertionHelper(node, assertionHelpers))
        ) {
          return true;
        }
        // In expect(price).toBe(10), the receiver contains the assertion call.
        return childNodes(node).some((child) => inspect(child) === true) || null;
      }
      case 'MemberExpression':
        return inspect(node.object) === true || (node.computed && inspect(node.property) === true) ? true : null;
      case 'TSAsExpression':
      case 'TSNonNullExpression':
      case 'TSSatisfiesExpression':
      case 'TSTypeAssertion':
      case 'TSInstantiationExpression':
      case 'ExpressionStatement':
        return inspect(node.expression);
      case 'ReturnStatement':
        return node.argument ? inspect(node.argument) : false;
      case 'AwaitExpression':
        return inspect(node.argument) === true ? true : null;
      case 'VariableDeclaration': {
        const results = node.declarations.map(inspect);
        return results.includes(true) ? true : results.includes(null) ? null : false;
      }
      case 'VariableDeclarator':
        if (node.id.type !== 'Identifier') return null;
        return node.init ? inspect(node.init) : false;
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
      case 'EmptyStatement':
      case 'Identifier':
      case 'Literal':
        return false;
      default:
        // Includes throws, conditional control flow, constructors, tagged templates and other opaque operations.
        return null;
    }
  }

  if (fn.generator || !fn.body) return null;
  const body = inspect(fn.body);
  return body === false && fn.params.some((param) => param.type !== 'Identifier') ? null : body;
}
