import type { Expression, Node } from 'oxc-parser';
import { childNodes, propertyName, unwrap, type FunctionNode } from './ast.ts';
import type { Values } from './values.ts';

const ASSERTION_MODULES = new Set([
  'vitest',
  '@jest/globals',
  '@playwright/test',
  'playwright/test',
  'bun:test',
  'chai',
]);
const EXPECT_CALLS = new Set(['soft', 'poll', 'element', 'hasAssertions', 'assertions']);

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
type Target = 'namespace' | 'nodeNamespace' | 'nodeAssert' | 'assert' | 'expect' | 'method' | null;

function runnerExport(name: string): Target {
  return name === 'assert' || name === 'expect' ? name : null;
}

/** A recognized assertion in the test body, an inspected body free of calls, or an opaque operation. */
export function bodyAssertion(fn: FunctionNode, values: Values, outer: readonly Node[]): boolean | null {
  const scopes = [...outer, fn];

  function target(expression: Expression): Target {
    const node = unwrap(expression);
    if (node.type === 'Identifier') {
      const source = values.importSource(node.name, scopes);
      if (source === null) return node.name === 'expect' && !values.declarationOf(node.name, scopes) ? 'expect' : null;
      const imported = values.importedName(node.name, scopes);
      if (NODE_ASSERT.has(source)) {
        if (imported === null) return 'nodeNamespace';
        if (imported === 'default' || imported === 'strict') return 'nodeAssert';
        return NODE_METHODS.has(imported) ? 'method' : null;
      }
      if (!ASSERTION_MODULES.has(source)) return null;
      return imported === null ? 'namespace' : runnerExport(imported);
    }
    if (node.type !== 'MemberExpression') return null;
    const base = target(node.object);
    const key = propertyName(node);
    if (key === null) return null;
    if (base === 'namespace') return runnerExport(key);
    if (base === 'nodeNamespace' || base === 'nodeAssert') {
      if (key === 'strict' || (base === 'nodeNamespace' && key === 'default')) return 'nodeAssert';
      return NODE_METHODS.has(key) ? 'method' : null;
    }
    if ((base === 'assert' && CHAI_METHODS.has(key)) || (base === 'expect' && EXPECT_CALLS.has(key))) return 'method';
    return null;
  }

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
        const api = target(node.callee);
        if (!node.optional && api !== null && api !== 'namespace' && api !== 'nodeNamespace') return true;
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
