import type { CallExpression, Expression, MemberExpression, Node } from 'oxc-parser';
import { classifyAssertionCall, classifyChaiPropertyAssertion, isExpectCall } from './assertion-call.ts';
import { propertyName, unwrap } from './ast.ts';
import { hashNodes } from './hash.ts';
import type { Values } from './values.ts';

/** What an assertion is read with: the names of the file it is written in, and the options of the scan. */
export interface AssertionContext {
  values: Values;
  scopes: readonly Node[];
  testPackages?: ReadonlySet<string>;
  assertionHelpers?: ReadonlySet<string>;
}

/** Wrappers that change an expression's type, or wait for it, but not which assertion it is. */
const TRANSPARENT = new Set<Node['type']>([
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'ChainExpression',
]);

const LOOPS = new Set<Node['type']>([
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
  'WhileStatement',
  'DoWhileStatement',
]);

const ITERATORS = new Set(['forEach', 'map', 'every', 'each']);

/** Functions named as project helpers that check something: `expectFilled()`, `assertTotals()`, `verifyOrder()`. */
const ASSERTION_NAME = /^(?:expect|assert|verify|should|must|ensure|check|validate)[A-Z_]/;

/** The member calls and properties written after a call, outermost last, as `.not` and `.toBe(1)` after `expect(x)`. */
function chainAfter(call: CallExpression, around: readonly Node[]): (CallExpression | MemberExpression)[] {
  const chain: (CallExpression | MemberExpression)[] = [];
  let current: Node = call;
  for (let index = around.length - 1; index >= 0; index--) {
    const parent = around[index];
    if (parent.type === 'MemberExpression' && parent.object === current) chain.push(parent);
    else if (parent.type === 'CallExpression' && parent.callee === current) chain.push(parent);
    else if (!TRANSPARENT.has(parent.type)) break;
    current = parent;
  }
  return chain;
}

function lastName(callee: Expression): string {
  const node = unwrap(callee);
  if (node.type === 'Identifier') return node.name;
  return (node.type === 'MemberExpression' ? propertyName(node) : null) ?? 'assertion';
}

/** A short text that is the same for the same assertion, wherever it moves: the matcher and a hash of its code. */
function fingerprint(name: string, code: Node): string {
  return `${name}:${(hashNodes([code]) as string).slice(0, 8)}`;
}

/**
 * The fingerprint of an assertion that checks a specific value, given the call that counts as the assertion and the
 * nodes around it, outermost first; null for a weak or vacuous one, or a call that isn't an assertion.
 */
export function specificAssertion(
  call: CallExpression,
  around: readonly Node[],
  { values, scopes, testPackages, assertionHelpers }: AssertionContext,
): string | null {
  const own = classifyAssertionCall(call, values, scopes, testPackages, assertionHelpers, around.at(-1));
  if (own.count === 0 || own.weak > 0 || own.vacuous > 0) return null;
  const name = lastName(call.callee);
  // `assert.equal()` is the whole assertion, as is each of `cy.get(row).should('exist').and('be.visible')`.
  if (!isExpectCall(call, values, scopes, testPackages)) return fingerprint(name, call);
  const chain = chainAfter(call, around);
  for (const [index, node] of chain.entries()) {
    const found =
      node.type === 'CallExpression'
        ? classifyAssertionCall(node, values, scopes, testPackages)
        : classifyChaiPropertyAssertion(node, chain[index + 1], values, scopes, testPackages);
    if (found.weak > 0 || found.vacuous > 0) return null;
  }
  const names = chain.flatMap((node) => (node.type === 'MemberExpression' ? [propertyName(node) ?? '[]'] : []));
  return fingerprint(names.length > 0 ? names.join('.') : name, chain.at(-1) ?? call);
}

/**
 * The fingerprint of a call whose name says it checks something, such as `ordersPage.expectFilled()`, for a helper the
 * scan can't look into; null for every other call.
 */
export function assertionNamedCall(call: CallExpression): string | null {
  const name = lastName(call.callee);
  return ASSERTION_NAME.test(name) ? fingerprint(`${name}()`, call) : null;
}

/** Whether what runs at a node runs again for each item of a list, given the nodes around it. */
export function isRepeated(around: readonly Node[]): boolean {
  return around.some((node) => {
    if (node.type !== 'CallExpression') return LOOPS.has(node.type);
    const callee = unwrap(node.callee);
    return callee.type === 'MemberExpression' && ITERATORS.has(propertyName(callee) as string);
  });
}

/** Whether a condition is written as a constant, as in `if (false)`; null when it isn't. */
function constant(test: Expression): boolean | null {
  const node = unwrap(test);
  if (node.type === 'Literal') return 'regex' in node || Boolean(node.value);
  if (node.type === 'UnaryExpression' && node.operator === '!') {
    const inner = constant(node.argument);
    return inner === null ? null : !inner;
  }
  return null;
}

/** Whether a `catch` ends in nothing but console output, so that the test goes on as if nothing had failed. */
function ignoresError(statements: readonly Node[]): boolean {
  return statements.every((statement) => {
    if (statement.type === 'EmptyStatement') return true;
    if (statement.type === 'ReturnStatement') {
      return statement.argument === null || unwrap(statement.argument).type === 'Literal';
    }
    if (statement.type !== 'ExpressionStatement') return false;
    const call = unwrap(statement.expression);
    if (call.type !== 'CallExpression') return false;
    const callee = unwrap(call.callee);
    const object = callee.type === 'MemberExpression' ? unwrap(callee.object) : null;
    return object?.type === 'Identifier' && object.name === 'console';
  });
}

/**
 * Whether what runs at a node can't fail the test, given the nodes around it from the test's function inwards: it comes
 * after a `return` or `throw`, is in a branch that never runs, or is in a `try` whose `catch` ignores the error. A `try`
 * in a loop is left alone, as that is how a retry is written.
 */
export function cannotFail(node: Node, around: readonly Node[], leaves: (statement: Node) => boolean): boolean {
  let current = node;
  for (let index = around.length - 1; index >= 0; index--) {
    const parent = around[index];
    if (parent.type === 'BlockStatement' && current.type !== 'FunctionDeclaration') {
      const at = parent.body.findIndex((statement) => statement === current);
      if (parent.body.slice(0, at).some((statement) => leaves(statement))) return true;
    } else if (parent.type === 'IfStatement' || parent.type === 'ConditionalExpression') {
      const value = constant(parent.test);
      if (value === false ? parent.consequent === current : value === true && parent.alternate === current) return true;
    } else if (parent.type === 'LogicalExpression' && parent.right === current) {
      const value = constant(parent.left);
      if (value === (parent.operator === '||') && parent.operator !== '??') return true;
    } else if (
      parent.type === 'TryStatement' &&
      parent.block === current &&
      parent.handler &&
      ignoresError(parent.handler.body.body) &&
      !around.slice(0, index).some((outer) => LOOPS.has(outer.type))
    ) {
      return true;
    }
    current = parent;
  }
  return false;
}
