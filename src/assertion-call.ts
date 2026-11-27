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
type Target = 'namespace' | 'nodeAssert' | 'assert' | 'expect' | 'method' | null;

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
        if (imported === null || imported === 'default' || imported === 'strict') return 'nodeAssert';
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
    if (base === 'nodeAssert') return NODE_METHODS.has(key) ? 'method' : null;
    if (base === 'assert' || (base === 'expect' && EXPECT_CALLS.has(key))) return 'method';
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
        if (!node.optional && api !== null && api !== 'namespace') return true;
        // In expect(price).toBe(10), the receiver contains the assertion call.
        return childNodes(node).some((child) => inspect(child) === true) || null;
      }
      case 'MemberExpression':
        return inspect(node.object) === true ? true : null;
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
