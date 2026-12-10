import type { CallExpression, Expression, NewExpression, Node } from 'oxc-parser';
import { childNodes, isFunctionNode, propertyName, unwrap, type FunctionNode } from './ast.ts';
import { moduleBinding } from './frameworks/bindings.ts';
import type { Framework } from './types.ts';
import { isScopeNode, type Values } from './values.ts';

const GLOBAL_ROOTS = new Set(['globalThis', 'window']);
const TIMERS_PROMISES = new Set(['node:timers/promises', 'timers/promises']);
const UTIL_MODULES = new Set(['node:util', 'util']);
const BUN_SLEEP = new Set(['sleep', 'sleepSync']);
const WDIO_RECEIVERS = new Set(['browser', 'driver']);

export const VARIABLE_WAIT_PATHS = new Set<Node['type']>([
  'IfStatement',
  'ConditionalExpression',
  'LogicalExpression',
  'SwitchCase',
  'CatchClause',
  'ForStatement',
  'ForOfStatement',
  'ForInStatement',
  'WhileStatement',
  'DoWhileStatement',
  'ChainExpression',
]);

export type WaitArgument = CallExpression['arguments'][number];

export interface WaitSite {
  arg: WaitArgument | undefined;
  variable: boolean;
}

function isGlobalIdentifier(expression: Expression, name: string, values: Values, scopes: readonly Node[]): boolean {
  const node = unwrap(expression);
  if (node.type === 'Identifier') return node.name === name && !values.declarationOf(name, scopes);
  if (node.type === 'MemberExpression' && propertyName(node) === name) {
    const object = unwrap(node.object);
    return object.type === 'Identifier' && GLOBAL_ROOTS.has(object.name) && !values.declarationOf(object.name, scopes);
  }
  return false;
}

function isCypressChain(expression: Expression, values: Values, scopes: readonly Node[]): boolean {
  let current = unwrap(expression);
  while (current.type === 'CallExpression' || current.type === 'MemberExpression') {
    current = unwrap(current.type === 'CallExpression' ? current.callee : current.object);
  }
  return current.type === 'Identifier' && current.name === 'cy' && !values.declarationOf('cy', scopes);
}

function isCypressAliasArg(arg: WaitArgument | undefined, values: Values, scopes: readonly Node[]): boolean {
  if (!arg || arg.type === 'SpreadElement') return false;
  const node = unwrap(arg);
  if (
    (node.type === 'Literal' && typeof node.value === 'string') ||
    node.type === 'TemplateLiteral' ||
    node.type === 'ArrayExpression'
  ) {
    return true;
  }
  const resolved = values.resolve(node, scopes);
  return resolved.ok && (typeof resolved.value === 'string' || Array.isArray(resolved.value));
}

function isPlaywrightPage(expression: Expression, isTracked: (name: string) => boolean): boolean {
  const receiver = unwrap(expression);
  if (receiver.type !== 'Identifier') {
    return receiver.type === 'MemberExpression' && propertyName(receiver) === 'page';
  }
  return receiver.name === 'page' || isTracked(receiver.name);
}

function isWdioReceiver(
  expression: Expression,
  values: Values,
  scopes: readonly Node[],
  isTracked: (name: string) => boolean,
): boolean {
  const receiver = unwrap(expression);
  if (receiver.type === 'MemberExpression') {
    const prop = propertyName(receiver);
    return prop !== null && WDIO_RECEIVERS.has(prop);
  }
  if (receiver.type !== 'Identifier') return false;
  if (isTracked(receiver.name)) return true;
  if (!WDIO_RECEIVERS.has(receiver.name)) return false;
  return (
    values.declarationOf(receiver.name, scopes) === null ||
    moduleBinding(receiver.name, values, scopes)?.source === '@wdio/globals'
  );
}

/** Whether an argument carries a framework receiver (`page` in Playwright, `browser`/`driver` in WebdriverIO). */
export function isWaitReceiver(
  framework: Framework,
  expression: Expression,
  values: Values,
  scopes: readonly Node[],
  isTracked: (name: string) => boolean,
): boolean {
  if (framework === 'playwright') return isPlaywrightPage(expression, isTracked);
  if (framework === 'webdriverio') return isWdioReceiver(expression, values, scopes, isTracked);
  return false;
}

function isModuleMethod(
  callee: Expression,
  modules: ReadonlySet<string>,
  methods: ReadonlySet<string>,
  values: Values,
  scopes: readonly Node[],
  allowDefault: boolean,
): boolean {
  const node = unwrap(callee);
  if (node.type === 'Identifier') {
    const binding = moduleBinding(node.name, values, scopes);
    return (
      binding !== null && modules.has(binding.source) && binding.imported !== null && methods.has(binding.imported)
    );
  }
  if (node.type !== 'MemberExpression') return false;
  const member = propertyName(node);
  if (member === null || !methods.has(member)) return false;
  const object = unwrap(node.object);
  if (object.type !== 'Identifier') return false;
  const binding = moduleBinding(object.name, values, scopes);
  return (
    binding !== null &&
    modules.has(binding.source) &&
    (binding.imported === null || (allowDefault && binding.imported === 'default'))
  );
}

const BUN_MODULES = new Set(['bun']);
const SET_TIMEOUT_METHOD = new Set(['setTimeout']);
const PROMISIFY_METHOD = new Set(['promisify']);

function isBunSleep(callee: Expression, values: Values, scopes: readonly Node[]): boolean {
  if (isModuleMethod(callee, BUN_MODULES, BUN_SLEEP, values, scopes, false)) return true;
  const node = unwrap(callee);
  if (node.type !== 'MemberExpression') return false;
  const member = propertyName(node);
  if (member === null || !BUN_SLEEP.has(member)) return false;
  const object = unwrap(node.object);
  return object.type === 'Identifier' && object.name === 'Bun' && !values.declarationOf('Bun', scopes);
}

function isPromisifiedSetTimeoutExpr(expression: Expression, values: Values, scopes: readonly Node[]): boolean {
  const node = unwrap(expression);
  if (node.type !== 'CallExpression') return false;
  const first = node.arguments.at(0);
  return (
    first !== undefined &&
    first.type !== 'SpreadElement' &&
    isModuleMethod(node.callee, UTIL_MODULES, PROMISIFY_METHOD, values, scopes, true) &&
    isGlobalIdentifier(first, 'setTimeout', values, scopes)
  );
}

function isPromisifiedSetTimeoutCall(callee: Expression, values: Values, scopes: readonly Node[]): boolean {
  const node = unwrap(callee);
  if (isPromisifiedSetTimeoutExpr(node, values, scopes)) return true;
  if (node.type !== 'Identifier') return false;
  const declaration = values.declarationOf(node.name, scopes);
  return (
    declaration?.type === 'VariableDeclarator' &&
    declaration.init !== null &&
    isPromisifiedSetTimeoutExpr(declaration.init, values, scopes)
  );
}

/** Recognizes a direct fixed-wait or sleep call and returns its duration argument, or null for non-wait calls. */
export function classifyFixedWaitCall(
  call: CallExpression,
  framework: Framework,
  values: Values,
  scopes: readonly Node[],
  isTracked: (name: string) => boolean,
): { arg: WaitArgument | undefined } | null {
  const callee = unwrap(call.callee);
  const member = callee.type === 'MemberExpression' ? propertyName(callee) : null;
  if (
    framework === 'playwright' &&
    callee.type === 'MemberExpression' &&
    member === 'waitForTimeout' &&
    isPlaywrightPage(callee.object, isTracked)
  ) {
    return { arg: call.arguments.at(0) };
  }
  if (
    framework === 'cypress' &&
    callee.type === 'MemberExpression' &&
    member === 'wait' &&
    isCypressChain(callee.object, values, scopes)
  ) {
    const arg = call.arguments.at(0);
    return isCypressAliasArg(arg, values, scopes) ? null : { arg };
  }
  if (
    framework === 'webdriverio' &&
    callee.type === 'MemberExpression' &&
    member === 'pause' &&
    isWdioReceiver(callee.object, values, scopes, isTracked)
  ) {
    return { arg: call.arguments.at(0) };
  }
  if (
    isBunSleep(callee, values, scopes) ||
    isModuleMethod(callee, TIMERS_PROMISES, SET_TIMEOUT_METHOD, values, scopes, true) ||
    isPromisifiedSetTimeoutCall(callee, values, scopes)
  ) {
    return { arg: call.arguments.at(0) };
  }
  return null;
}

function invokesResolve(
  callback: Expression,
  resolveName: string,
  executor: FunctionNode,
  values: Values,
  outerScopes: readonly Node[],
): boolean {
  const node = unwrap(callback);
  if (node.type === 'Identifier') {
    return node.name === resolveName && values.declarationOf(resolveName, outerScopes) === executor;
  }
  if (!isFunctionNode(node)) return false;
  const scopes = [...outerScopes, node];
  let found = false;
  const walk = (cur: Node): void => {
    if (found) return;
    if (cur.type === 'FunctionDeclaration' || isFunctionNode(cur) || cur.type === 'ClassDeclaration') return;
    const scoped = isScopeNode(cur);
    if (scoped) scopes.push(cur);
    if (cur.type === 'CallExpression') {
      const callee = unwrap(cur.callee);
      if (
        callee.type === 'Identifier' &&
        callee.name === resolveName &&
        values.declarationOf(resolveName, scopes) === executor
      ) {
        found = true;
      }
    }
    for (const child of childNodes(cur)) walk(child);
    if (scoped) scopes.pop();
  };
  walk(node.body as Node);
  return found;
}

/** Recognizes `new Promise((resolve) => setTimeout(resolve, ms))` sleep expressions. */
export function findPromiseSleepWaits(
  node: NewExpression,
  values: Values,
  outerScopes: readonly Node[],
  variable: boolean,
): WaitSite[] {
  if (!isGlobalIdentifier(node.callee, 'Promise', values, outerScopes)) return [];
  const executor = node.arguments.at(0);
  if (!executor || !isFunctionNode(executor)) return [];
  const param = executor.params.at(0);
  if (param?.type !== 'Identifier') return [];
  const resolveName = param.name;
  const scopes = [...outerScopes, executor];
  const sites: WaitSite[] = [];
  const walk = (cur: Node, varied: boolean): void => {
    if (cur.type === 'FunctionDeclaration' || isFunctionNode(cur) || cur.type === 'ClassDeclaration') return;
    const scoped = isScopeNode(cur);
    if (scoped) scopes.push(cur);
    if (
      cur.type === 'CallExpression' &&
      cur.arguments.length >= 2 &&
      isGlobalIdentifier(cur.callee, 'setTimeout', values, scopes)
    ) {
      const cb = cur.arguments[0];
      if (cb.type !== 'SpreadElement' && invokesResolve(cb, resolveName, executor, values, scopes)) {
        sites.push({ arg: cur.arguments[1], variable: varied });
      }
    }
    const nextVaried = varied || VARIABLE_WAIT_PATHS.has(cur.type);
    for (const child of childNodes(cur)) walk(child, nextVaried);
    if (scoped) scopes.pop();
  };
  walk(executor.body as Node, variable);
  return sites;
}
