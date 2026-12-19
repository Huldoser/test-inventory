import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  Argument,
  ArrayExpression,
  CallExpression,
  Expression,
  NewExpression,
  Node,
  ObjectExpression,
} from 'oxc-parser';
import {
  childNodes,
  isFunctionNode,
  propertyKey,
  propertyName,
  returnValues,
  unwrap,
  type FunctionNode,
} from './ast.ts';
import { fileDiagnostic, toDiagnostic } from './diagnostics.ts';
import { readFailure } from './files.ts';
import { folders } from './framework-version.ts';
import {
  commonJsExport,
  exportName,
  moduleExportsValue,
  ownExport,
  parseModule,
  requiredModule,
  starReexport,
} from './frameworks/bindings.ts';
import { atLeast, problem } from './frameworks/common.ts';
import type { ModuleReader, ModuleSource, Span } from './model.ts';
import { parseFile, type ParsedFile } from './parse.ts';
import { findFile } from './resolve.ts';
import { snippet } from './source.ts';
import type { ConfigRecord, Diagnostic, DiagnosticLevel, Framework, ProjectRecord } from './types.ts';
import { assignedNames, bindingNames, isKey, isScopeNode, Values, type Value } from './values.ts';
import { VITEST_INCLUDE, VITEST_TYPECHECK_INCLUDE, vitestExclude } from './vitest-defaults.ts';
import { readToml, TomlError } from './toml.ts';
import { readYaml, YamlError } from './yaml.ts';

/** Config file names in the order each runner looks for them in a folder. */
const CONFIG_FILES: Record<Framework, string[]> = {
  playwright: ['.ts', '.js', '.mts', '.mjs', '.cts', '.cjs'].map((extension) => `playwright.config${extension}`),
  vitest: ['vitest.config', 'vite.config'].flatMap((name) =>
    ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'].map((extension) => name + extension),
  ),
  jest: ['.js', '.ts', '.mjs', '.mts', '.cjs', '.cts', '.json'].map((extension) => `jest.config${extension}`),
  mocha: ['.cjs', '.js', '.mjs', '.yaml', '.yml', '.jsonc', '.json'].map((extension) => `.mocharc${extension}`),
  // From the root, which the jasmine command runs in; `.mjs` from Jasmine 5.
  jasmine: ['.mjs', '.json', '.js'].map((extension) => `spec/support/jasmine${extension}`),
  // From Cypress 16.5, `.mts` and `.cts` are also found without `--config-file`.
  cypress: ['.ts', '.mjs', '.cjs', '.js', '.mts', '.cts'].map((extension) => `cypress.config${extension}`),
  // The files `wdio run` takes without a config named, in its order.
  webdriverio: ['.js', '.ts', '.mjs', '.mts', '.cjs', '.cts'].map((extension) => `wdio.conf${extension}`),
  node: [],
  bun: ['bunfig.toml'],
};

/** Methods that change the object or list they are called on. */
const CHANGING_METHODS = new Set([
  'push',
  'pop',
  'shift',
  'unshift',
  'splice',
  'sort',
  'reverse',
  'fill',
  'copyWithin',
]);

/** A change a module makes to a constant after declaring it: to one of its keys, or to all of it when `key` is null. */
interface Change {
  key: string | null;
  node: Node;
}

/**
 * The changes a module makes to its constants after declaring them, by declaration: assignments to their members,
 * `delete`, `++`, methods such as `push()` and `Object.assign()`, as a config that fills `projects` in a loop does.
 */
function changesIn(parsed: ParsedFile, values: Values): Map<Node, Change[]> {
  const changes = new Map<Node, Change[]>();
  const scopes: Node[] = [];
  const record = (target: Expression, node: Node) => {
    let expression = unwrap(target);
    let key: string | null = null;
    while (expression.type === 'MemberExpression') {
      key = propertyName(expression);
      expression = unwrap(expression.object);
    }
    const declaration = expression.type === 'Identifier' ? values.declarationOf(expression.name, scopes) : null;
    if (declaration) changes.set(declaration, [...(changes.get(declaration) ?? []), { key, node }]);
  };
  const visit = (node: Node) => {
    const isScope = isScopeNode(node);
    if (isScope) scopes.push(node);
    if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression') record(node.left, node);
    if (node.type === 'UpdateExpression' || (node.type === 'UnaryExpression' && node.operator === 'delete')) {
      record(node.argument, node);
    }
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression') {
      const method = propertyName(node.callee);
      const isAssign =
        method === 'assign' && node.callee.object.type === 'Identifier' && node.callee.object.name === 'Object';
      if (isAssign && node.arguments[0] && node.arguments[0].type !== 'SpreadElement') record(node.arguments[0], node);
      else if (CHANGING_METHODS.has(method ?? '')) record(node.callee.object, node);
    }
    for (const child of childNodes(node)) visit(child);
    if (isScope) scopes.pop();
  };
  visit(parsed.program);
  return changes;
}

/** The functions configs are written with, which return the config they are given or merge the ones they are given. */
const CONFIG_FUNCTIONS = new Set(['defineConfig', 'defineProject', 'mergeConfig']);

/** The modules whose default export is next/jest's `nextJest()`. */
const NEXT_JEST = new Set(['next/jest', 'next/jest.js']);

/**
 * The mocks next/jest maps imports to before the custom config's `moduleNameMapper`: files of the `next` package, which
 * dependencies leave out as they do any installed package.
 */
const NEXT_JEST_MOCKS = {
  '^.+\\.module\\.(css|sass|scss)$': 'next/dist/build/jest/object-proxy.js',
  '^.+\\.(css|sass|scss)$': 'next/dist/build/jest/__mocks__/styleMock.js',
  '^.+\\.(png|jpg|jpeg|gif|webp|avif|ico|bmp)$': 'next/dist/build/jest/__mocks__/fileMock.js',
  '^.+\\.(svg)$': 'next/dist/build/jest/__mocks__/fileMock.js',
  '@next/font/(.*)': 'next/dist/build/jest/__mocks__/nextFontMock.js',
  'next/font/(.*)': 'next/dist/build/jest/__mocks__/nextFontMock.js',
  '^server-only$': 'next/dist/build/jest/__mocks__/empty.js',
};

/** A file a config is read from: the config itself, or a module it imports settings from, at `file`. */
interface ConfigFrame {
  parsed: ParsedFile;
  values: Values;
  relativeFilePath: string;
  file: string;
  readModule: ModuleReader;
}

/** A function a config calls to build its settings, the module that declares it and the scopes around it there. */
interface Factory {
  fn: FunctionNode;
  frame: ConfigFrame;
  scopes: readonly Node[];
}

/** A config function being read at one of its calls. */
interface FactoryCall {
  fn: FunctionNode;
  /** Each name its parameters declare, bound to the setting of the argument it takes. */
  parameters: Map<string, Setting>;
  /** The constants worked out inside it, which another call can give other values. */
  done: Map<unknown, Setting | null>;
}

/** Where a function a config calls comes from: the module, or `''` for a global, and the name it exports it under. */
interface Origin {
  source: string;
  name: string;
}

/**
 * Node.js path functions a config builds its folders with, given the folder the runner starts in: the root, which
 * `path.resolve()` resolves a relative path from.
 */
const PATH_FUNCTIONS: Record<string, (root: string, ...parts: string[]) => string> = {
  'path.join': (_, ...parts) => path.join(...parts),
  'path.resolve': (root, ...parts) => path.resolve(root, ...parts),
  'path.dirname': (_, part) => path.dirname(part),
  'url.fileURLToPath': (_, url) => fileURLToPath(url),
};

/** Where an expression is written. */
interface Site {
  frame: ConfigFrame;
  node: Span;
}

/** A setting the scan can't work out without running the config. `where` is null for a config it couldn't read at all. */
export interface Unknown {
  kind: 'unknown';
  where: Site | null;
}

/**
 * A config setting: a value, an object or a list of settings, or one the scan can't work out. An object's `rest` is a
 * spread the scan can't work out, which may set any key not written after it.
 */
export type Setting =
  | { kind: 'value'; value: string | number | boolean | null | undefined }
  | { kind: 'regex'; source: string; flags: string }
  | ObjectSetting
  | { kind: 'list'; items: Setting[]; where?: Site }
  | Unknown;

export interface ObjectSetting {
  kind: 'object';
  keys: Map<string, Setting>;
  rest: Unknown | null;
  /** Where the object is written; absent for one the scan builds, as by merging two. */
  where?: Site;
}

/** What `read` returns, or null when it throws, as `fileURLToPath()` does for a URL that isn't a file's. */
function attempt(read: () => string): string | null {
  try {
    return read();
  } catch {
    return null;
  }
}

function unknown(where: Site): Unknown {
  return { kind: 'unknown', where };
}

const UNDEFINED: Setting = { kind: 'value', value: undefined };

function emptyObject(): ObjectSetting {
  return { kind: 'object', keys: new Map(), rest: null };
}

function fromValue(value: Value): Setting {
  if (Array.isArray(value)) return { kind: 'list', items: value.map(fromValue) };
  if (typeof value === 'object' && value !== null) {
    const keys = new Map(Object.entries(value).map(([key, item]) => [key, fromValue(item)]));
    return { kind: 'object', keys, rest: null };
  }
  return { kind: 'value', value };
}

/** The source text of a setting the scan can't work out; null for one of a config it couldn't read at all. */
export function unknownText(setting: Unknown): string | null {
  const { where } = setting;
  return where && snippet(where.frame.parsed.source.text.slice(where.node.start, where.node.end));
}

/** The setting under a key; null when the config doesn't set it. */
function child(setting: Setting, key: string): Setting | null {
  if (setting.kind === 'unknown') return setting;
  if (setting.kind !== 'object') return null;
  return setting.keys.get(key) ?? setting.rest;
}

/** The setting under a path of keys, such as `['test', 'globals']`; null when the config doesn't set it. */
export function settingAt(setting: Setting, keys: readonly string[]): Setting | null {
  return keys.reduce<Setting | null>((current, key) => (current === null ? null : child(current, key)), setting);
}

function isNullish(setting: Setting): boolean {
  return setting.kind === 'value' && (setting.value === null || setting.value === undefined);
}

/**
 * `{ ...base, ...over }`: each key `over` sets replaces the one in `base`, and a spread of `over` that the scan can't
 * work out may replace any. `at` is where the spread is written. A copy when `over` sets anything.
 */
function spread(base: ObjectSetting, over: Setting, at: Site): ObjectSetting {
  // Spreading null, undefined, a boolean or a number adds nothing.
  if (over.kind === 'value' && typeof over.value !== 'string') return base;
  if (over.kind !== 'object') return { kind: 'object', keys: new Map(), rest: unknown(at) };
  if (over.rest) return { kind: 'object', keys: new Map(over.keys), rest: over.rest };
  return { kind: 'object', keys: new Map([...base.keys, ...over.keys]), rest: base.rest };
}

/**
 * The config next/jest's `createJestConfig()` gives Jest for a custom one: the custom config, with next/jest's mocks
 * before its `moduleNameMapper`, which can replace them, and `/node_modules/` and `/.next/` before its
 * `testPathIgnorePatterns`. `at` is the call.
 */
function withNextJest(custom: Setting, at: Site): ObjectSetting {
  const config = spread(emptyObject(), custom, at);
  const keys = new Map(config.keys);
  const mocks = fromValue(NEXT_JEST_MOCKS) as ObjectSetting;
  const mapper = child(config, 'moduleNameMapper');
  // A spread in the custom mapper the scan can't work out stays its unknown rest, as in any mapper, and the mocks stay
  // too: it replaces one only by setting the same pattern. A whole mapper it can't work out may map any import.
  const merged: Setting =
    mapper?.kind === 'object'
      ? { kind: 'object', keys: new Map([...mocks.keys, ...mapper.keys]), rest: mapper.rest }
      : unknown(at);
  keys.set('moduleNameMapper', mapper === null ? mocks : merged);
  const ignored = child(config, 'testPathIgnorePatterns');
  const own = ignored === null ? [] : ignored.kind === 'list' ? ignored.items : [unknown(at)];
  keys.set('testPathIgnorePatterns', {
    kind: 'list',
    items: [fromValue('/node_modules/'), fromValue('/.next/'), ...own],
  });
  return { ...config, keys };
}

/** `{ ...a, ...b }` of two objects either of which may be unset, as Playwright merges `use` and `expect`. */
function assign(a: Setting | null, b: Setting | null, at: Site): ObjectSetting {
  return [a, b].reduce<ObjectSetting>((merged, over) => (over ? spread(merged, over, at) : merged), emptyObject());
}

/**
 * Playwright's `defineConfig(base, over)`: `over`'s keys replace `base`'s, but `expect`, `use` and `build` merge key by
 * key, and `projects` by name. `webServer`, whose lists Playwright joins, isn't read.
 */
function playwrightMerge(base: ObjectSetting, over: Setting, at: Site): ObjectSetting {
  const merged = spread(base, over, at);
  if (over.kind !== 'object' || over.rest) return merged;
  for (const key of ['expect', 'use', 'build']) {
    if (merged.keys.has(key)) merged.keys.set(key, assign(child(base, key), child(over, key), at));
  }
  const overrides = child(over, 'projects');
  // Without projects of its own, `over` keeps those of `base`; with `projects: undefined`, it drops them.
  if (overrides === null || isNullish(overrides)) return merged;
  const projects = child(base, 'projects');
  const items = projects === null || isNullish(projects) ? [] : projects.kind === 'list' ? projects.items : null;
  const isKnown = items !== null && overrides.kind === 'list';
  merged.keys.set('projects', isKnown ? mergeProjects(items, overrides.items, at) : unknown(at));
  return merged;
}

/**
 * Playwright's projects of a config with those of a config over it merged in by name, with their `use` key by key; the
 * others are added after, the last of each name. Unknown when the scan can't tell a project's name.
 */
function mergeProjects(base: Setting[], overrides: Setting[], at: Site): Setting {
  const byName = new Map<string | undefined, Setting>();
  for (const project of overrides) {
    const name = projectName(project);
    if (name === null) return unknown(at);
    byName.set(name, project);
  }
  const projects: Setting[] = [];
  for (const project of base) {
    const name = projectName(project);
    if (name === null) return unknown(at);
    const override = byName.get(name);
    byName.delete(name);
    if (!override) {
      projects.push(project);
      continue;
    }
    const merged = spread(spread(emptyObject(), project, at), override, at);
    merged.keys.set('use', assign(child(project, 'use'), child(override, 'use'), at));
    projects.push(merged);
  }
  return { kind: 'list', items: [...projects, ...byName.values()] };
}

/** The name Playwright merges a project by: undefined when unset, null when the scan can't tell. */
function projectName(project: Setting): string | undefined | null {
  const name = child(project, 'name');
  if (name === null || (name.kind === 'value' && name.value === undefined)) return undefined;
  return name.kind === 'value' && typeof name.value === 'string' ? name.value : null;
}

/**
 * One of two settings, as the two sides of a condition: what both agree on is known, and the rest is unknown at `at`,
 * where the condition is written. Null is a setting neither side sets.
 */
function either(a: Setting | null, b: Setting | null, at: Site): Setting {
  if (a !== null && (a === b || (a.kind === 'value' && b?.kind === 'value' && a.value === b.value))) return a;
  if (a?.kind !== 'object' || b?.kind !== 'object') return unknown(at);
  const keys = new Map<string, Setting>();
  for (const key of new Set([...a.keys.keys(), ...b.keys.keys()]))
    keys.set(key, either(child(a, key), child(b, key), at));
  return { kind: 'object', keys, rest: a.rest === b.rest ? a.rest : unknown(at), where: at };
}

/**
 * Vite's `mergeConfig(base, over)`: objects merge key by key, lists are joined with a single setting taken as a list
 * of one, and `null` or `undefined` keeps the other side.
 */
export function mergeDeep(base: Setting, over: Setting, rootPath = ''): Setting {
  if (isNullish(over)) return base;
  if (isNullish(base) || over.kind === 'unknown') return over;
  if (base.kind === 'list' || over.kind === 'list') {
    // A list joined to one the scan can't work out can't be worked out either.
    if (base.kind === 'unknown') return base;
    const items = (setting: Setting) => (setting.kind === 'list' ? setting.items : [setting]);
    return { kind: 'list', items: [...items(base), ...items(over)] };
  }
  if (over.kind !== 'object' || (base.kind !== 'object' && base.kind !== 'unknown')) return over;
  const keys = new Map(base.kind === 'object' && !over.rest ? base.keys : []);
  for (const [key, value] of over.keys) {
    const existing = child(base, key);
    keys.set(
      key,
      existing
        ? key === 'alias' && (rootPath === '' || rootPath === 'resolve')
          ? mergeAliases(existing, value)
          : mergeDeep(existing, value, rootPath ? `${rootPath}.${key}` : key)
        : value,
    );
  }
  return { kind: 'object', keys, rest: over.rest ?? (base.kind === 'object' ? base.rest : base) };
}

/** Vite puts overriding list aliases first and normalizes object aliases when either side is a list. */
function mergeAliases(base: Setting, over: Setting): Setting {
  if (isNullish(over)) return base;
  if (isNullish(base)) return over;
  if (base.kind === 'object' && over.kind === 'object') {
    return {
      kind: 'object',
      keys: new Map([...(over.rest ? [] : base.keys), ...over.keys]),
      rest: over.rest ?? base.rest,
    };
  }
  const entries = (setting: Setting): Setting[] => {
    if (setting.kind === 'list') return setting.items;
    if (setting.kind !== 'object') return [setting];
    return [
      ...[...setting.keys].map(([find, replacement]): Setting => ({
        kind: 'object',
        keys: new Map<string, Setting>([
          ['find', { kind: 'value', value: find }],
          ['replacement', replacement],
        ]),
        rest: null,
      })),
      ...(setting.rest ? [setting.rest] : []),
    ];
  };
  return { kind: 'list', items: [...entries(over), ...entries(base)] };
}

/** Works out a config's settings from its code, following the modules it imports them from. */
class ConfigCode {
  /** The modules read for the config besides itself, in the order they were first followed. */
  readonly followed: string[] = [];
  private readonly main: ConfigFrame;
  private readonly framework: Framework;
  private readonly root: string;
  private readonly version: [number, number] | null;
  private readonly frames = new Map<ModuleSource, ConfigFrame>();
  private readonly changes = new Map<ConfigFrame, Map<Node, Change[]>>();
  /** Constants and exports worked out, each once however often the config refers to it. */
  private readonly done = new Map<unknown, Setting | null>();
  /** Constants and exports being worked out, to stop at one that refers back to itself. */
  private readonly pending = new Set<unknown>();
  /** The config functions being read at a call, innermost last. */
  private readonly calls: FactoryCall[] = [];

  constructor(main: ConfigFrame, framework: Framework, root: string, version: [number, number] | null) {
    this.main = main;
    this.framework = framework;
    this.root = root;
    this.version = version;
  }

  /** What a module exports under a name; null when it doesn't export it. `site` is where the name is imported. */
  exported(frame: ConfigFrame, name: string, site: Site): Setting | null {
    const { program } = frame.parsed;
    const own = ownExport(program, name);
    if (own?.kind === 'default') return this.config(own.value, frame, [program]);
    if (own) {
      const at = { frame, node: own.statement };
      const found =
        own.kind === 'specifier' && own.source !== null
          ? this.fromModule(frame, own.source, own.local, at)
          : this.named(own.kind === 'specifier' ? own.local : name, frame, [program], at);
      return found ?? unknown(at);
    }
    if (name === 'default') {
      // `export *` passes on every name but the default.
      const commonJs = program.body.map(moduleExportsValue).find((value) => value !== null);
      return commonJs ? this.config(commonJs, frame, [program]) : null;
    }
    // A name a CommonJS module exports, as WebdriverIO's `exports.config = { ... }`.
    const commonJs = commonJsExport(program, name);
    if (commonJs) return this.config(commonJs, frame, [program]);
    for (const statement of program.body) {
      const source = starReexport(statement);
      const found = source === null ? null : this.fromModule(frame, source, name, site);
      if (found) return found;
    }
    return null;
  }

  /** A module's default export, which Jest calls when it is a function, and awaits. */
  private config(node: Expression, frame: ConfigFrame, scopes: readonly Node[]): Setting {
    if (this.framework !== 'jest') return this.evaluate(node, frame, scopes);
    let fn: Node = unwrap(node);
    let around = scopes;
    if (fn.type === 'Identifier') {
      const constant = frame.values.constantOf(fn.name, scopes);
      if (constant) [fn, around] = [unwrap(constant.init), constant.scopes];
    }
    return fn.type === 'FunctionDeclaration' || isFunctionNode(fn)
      ? this.returned(fn, frame, around)
      : this.evaluate(node, frame, scopes);
  }

  /** Works out an expression; `scopes` are the scope nodes around it, outermost first. */
  private evaluate(node: Expression, frame: ConfigFrame, scopes: readonly Node[]): Setting {
    const expression = unwrap(node);
    const site = { frame, node: expression };
    switch (expression.type) {
      case 'ObjectExpression':
        return this.object(expression, frame, scopes);
      case 'ArrayExpression':
        return this.list(expression, frame, scopes);
      case 'CallExpression':
        return this.call(expression, frame, scopes);
      case 'NewExpression':
        return this.newUrl(expression, frame, scopes);
      case 'BinaryExpression': {
        if (expression.operator !== '+') break;
        const left = this.evaluate(expression.left, frame, scopes);
        const right = this.evaluate(expression.right, frame, scopes);
        if (left.kind === 'value' && right.kind === 'value') {
          if (typeof left.value === 'string' || typeof right.value === 'string') {
            return { kind: 'value', value: String(left.value) + String(right.value) };
          }
        }
        break;
      }
      case 'LogicalExpression': {
        // As a config function writes an optional argument, `options ?? {}` or `folder || './e2e'`.
        const left = this.evaluate(expression.left, frame, scopes);
        if (left.kind === 'unknown') break;
        const isFalsy = left.kind === 'value' && !left.value;
        const { operator } = expression;
        const takesRight = operator === '??' ? isNullish(left) : operator === '||' ? isFalsy : !isFalsy;
        return takesRight ? this.evaluate(expression.right, frame, scopes) : left;
      }
      case 'TemplateLiteral': {
        const values = expression.expressions.map((item) => this.evaluate(item, frame, scopes));
        if (values.every((item) => item.kind === 'value')) {
          const value = expression.quasis
            .map(
              (item, index) =>
                (item.value.cooked as string) + (index < values.length ? String(values[index].value) : ''),
            )
            .join('');
          return { kind: 'value', value };
        }
        break;
      }
      case 'Literal':
        if ('regex' in expression)
          return { kind: 'regex', source: expression.regex.pattern, flags: expression.regex.flags };
        break;
      case 'Identifier': {
        const named = this.named(expression.name, frame, scopes, site);
        if (named) return named;
        // Vite and Playwright give a config `__dirname` and `__filename`, also in an ES module.
        const isGlobal = frame.values.declarationOf(expression.name, scopes) === null;
        if (isGlobal && expression.name === '__dirname') return { kind: 'value', value: path.dirname(frame.file) };
        if (isGlobal && expression.name === '__filename') return { kind: 'value', value: frame.file };
        break;
      }
      case 'MemberExpression': {
        // Device presets set browser emulation options and leave recording and other project settings alone.
        if (this.framework === 'playwright' && expression.computed) {
          const origin = this.origin(unwrap(expression.object), frame, scopes);
          if (
            origin?.name === 'devices' &&
            ['@playwright/test', 'playwright/test', 'playwright'].includes(origin.source)
          ) {
            const fields = [
              'userAgent',
              'viewport',
              'screen',
              'deviceScaleFactor',
              'isMobile',
              'hasTouch',
              'defaultBrowserType',
            ];
            return { kind: 'object', keys: new Map(fields.map((field) => [field, unknown(site)])), rest: null };
          }
        }
        if (expression.object.type === 'MetaProperty') return this.importMeta(propertyName(expression), frame, site);
        // A member of an object written in the config, as in `shared.test`, keeps what the scan can't work out in it.
        const name = propertyName(expression);
        if (name === null) break;
        const object = this.evaluate(expression.object, frame, scopes);
        const found = object.kind === 'object' ? child(object, name) : null;
        if (found) return found;
        break;
      }
    }
    const resolved = frame.values.resolve(expression, scopes);
    return resolved.ok ? fromValue(resolved.value) : unknown(site);
  }

  /**
   * What a name refers to: a constant written in the module, or what another module exports under the imported name;
   * null for any other name, whose value the file's own evaluation works out if it can.
   */
  private named(name: string, frame: ConfigFrame, scopes: readonly Node[], site: Site): Setting | null {
    const constant = frame.values.constantOf(name, scopes);
    const declaration = frame.values.declarationOf(name, scopes);
    // A function declares its own parameters.
    const parameter = this.calls.find((call) => call.fn === declaration)?.parameters.get(name);
    if (parameter) return parameter;
    if (constant) {
      const call = this.calls.findLast((item) => constant.scopes.includes(item.fn));
      const read = () => this.evaluate(constant.init, frame, constant.scopes);
      const setting = this.once(constant.init, site, read, call?.done);
      return this.changed(setting, frame, declaration as Node);
    }
    // An import, or a local file loaded with `require()`, which reads as one.
    const source = frame.values.importSource(name, scopes);
    const imported = frame.values.importedName(name, scopes);
    if (source === null || imported === null) return null;
    if (source === 'vitest/config' || source === 'vitest/node') {
      const defaults = this.vitestDefaults(imported, site);
      if (defaults) return defaults;
    }
    return this.fromModule(frame, source, imported, site) ?? unknown(site);
  }

  /**
   * The defaults Vitest exports from `vitest/config`, for the version of the project: `defaultInclude`,
   * `defaultExclude`, and of `configDefaults` the file settings, the others being unknown at `site`.
   */
  private vitestDefaults(name: string, site: Site): Setting | null {
    const exclude = vitestExclude(this.version);
    if (name === 'defaultInclude') return fromValue(VITEST_INCLUDE);
    if (name === 'defaultExclude') return fromValue(exclude);
    if (name !== 'configDefaults') return null;
    const typecheck = fromValue({ include: VITEST_TYPECHECK_INCLUDE, exclude }) as ObjectSetting;
    const defaults = fromValue({ include: VITEST_INCLUDE, exclude, includeSource: [] }) as ObjectSetting;
    defaults.keys.set('typecheck', { ...typecheck, rest: unknown(site) });
    return { ...defaults, rest: unknown(site) };
  }

  /**
   * A constant's setting as the module leaves it: a key it changes later is unknown there, and all of it when the
   * module changes the whole object or a list.
   */
  private changed(setting: Setting, frame: ConfigFrame, declaration: Node): Setting {
    let found = this.changes.get(frame);
    if (!found) {
      found = changesIn(frame.parsed, frame.values);
      this.changes.set(frame, found);
    }
    const changes = found.get(declaration) ?? [];
    if (changes.length === 0) return setting;
    // A change to a list or a value changes all of it.
    if (setting.kind !== 'object') return unknown({ frame, node: changes[0].node });
    const whole = changes.find((change) => change.key === null);
    if (whole) return unknown({ frame, node: whole.node });
    const keys = new Map(setting.keys);
    for (const { key, node } of changes) keys.set(key as string, unknown({ frame, node }));
    return { ...setting, keys };
  }

  /** What a module an import names exports under a name; null when the module doesn't export it. */
  private fromModule(frame: ConfigFrame, specifier: string, name: string, site: Site): Setting | null {
    if (specifier.endsWith('.json')) {
      // A JSON file, required or imported with `with { type: 'json' }`, is its value.
      const module = frame.readModule(specifier);
      if ('reason' in module) return unknown(site);
      const value = attemptJson(module.code);
      if (value === null) return unknown(site);
      if (!this.followed.includes(module.relativeFilePath)) this.followed.push(module.relativeFilePath);
      const setting = fromValue(value.json);
      return name === 'default' ? setting : child(setting, name);
    }
    const module = this.open(frame, specifier);
    if (!module) return unknown(site);
    return this.once(`${module.relativeFilePath}\0${name}`, site, () => this.exported(module, name, site));
  }

  private once<T extends Setting | null>(key: unknown, site: Site, read: () => T, done = this.done): T | Unknown {
    if (done.has(key)) return done.get(key) as T;
    if (this.pending.has(key)) return unknown(site);
    this.pending.add(key);
    const result = read();
    this.pending.delete(key);
    done.set(key, result);
    return result;
  }

  /** A module a config file imports, read once; null when it isn't a local file or can't be parsed. */
  private open(frame: ConfigFrame, specifier: string): ConfigFrame | null {
    const module = frame.readModule(specifier);
    if ('reason' in module) return null;
    let opened = this.frames.get(module);
    if (!opened) {
      const parsed = parseModule(module);
      if (parsed.error) return null;
      opened = {
        parsed,
        values: new Values(),
        relativeFilePath: module.relativeFilePath,
        file: path.resolve(this.root, module.relativeFilePath),
        readModule: module.readModule,
      };
      this.frames.set(module, opened);
      if (module.relativeFilePath !== this.main.relativeFilePath) this.followed.push(module.relativeFilePath);
    }
    return opened;
  }

  private object(node: ObjectExpression, frame: ConfigFrame, scopes: readonly Node[]): Setting {
    let object = emptyObject();
    for (const property of node.properties) {
      if (property.type === 'SpreadElement') {
        object = this.spreadInto(object, property.argument, frame, scopes);
        continue;
      }
      const key =
        !property.computed && property.key.type === 'Identifier'
          ? { ok: true as const, value: property.key.name }
          : frame.values.resolve(property.key as Expression, scopes);
      if (!key.ok || !isKey(key.value)) {
        // The key could be any name, so it may replace any setting written before it.
        object = { kind: 'object', keys: new Map(), rest: unknown({ frame, node: property.key }) };
        continue;
      }
      // A method or getter is a function, which the scan can't work out.
      object.keys.set(String(key.value), this.evaluate(property.value, frame, scopes));
    }
    return { ...object, where: { frame, node } };
  }

  /**
   * `{ ...object, ...argument }`, also for an argument that picks between two objects, as in
   * `...(process.env.CI ? { retry: 2 } : {})` or `...(process.env.CI && { retry: 2 })`.
   */
  private spreadInto(
    object: ObjectSetting,
    argument: Expression,
    frame: ConfigFrame,
    scopes: readonly Node[],
  ): ObjectSetting {
    const node = unwrap(argument);
    const at = { frame, node };
    const spreadOf = (expression: Expression) => spread(object, this.evaluate(expression, frame, scopes), at);
    if (node.type === 'ConditionalExpression') {
      return either(spreadOf(node.consequent), spreadOf(node.alternate), at) as ObjectSetting;
    }
    // When the left side is false, so is the whole, and spreading it adds nothing.
    if (node.type === 'LogicalExpression' && node.operator === '&&') {
      return either(object, spreadOf(node.right), at) as ObjectSetting;
    }
    return spreadOf(node);
  }

  private list(node: ArrayExpression, frame: ConfigFrame, scopes: readonly Node[]): Setting {
    const items: Setting[] = [];
    for (const element of node.elements) {
      if (element === null) return unknown({ frame, node });
      if (element.type !== 'SpreadElement') {
        items.push(this.evaluate(element, frame, scopes));
        continue;
      }
      // A spread the scan can't work out is one unknown item, so the items it can are kept.
      const spreadList = this.evaluate(element.argument, frame, scopes);
      if (spreadList.kind === 'list') items.push(...spreadList.items);
      else items.push(unknown({ frame, node: element }));
    }
    return { kind: 'list', items, where: { frame, node } };
  }

  /** `import.meta.dirname`, `filename` and `url` of the file. */
  private importMeta(name: string | null, frame: ConfigFrame, site: Site): Setting {
    if (name === 'dirname') return { kind: 'value', value: path.dirname(frame.file) };
    if (name === 'filename') return { kind: 'value', value: frame.file };
    return name === 'url' ? { kind: 'value', value: pathToFileURL(frame.file).href } : unknown(site);
  }

  /** `new URL(path, base)`, as in `new URL('./e2e', import.meta.url)`, as the URL's text. */
  private newUrl(node: NewExpression, frame: ConfigFrame, scopes: readonly Node[]): Setting {
    const isUrl = node.callee.type === 'Identifier' && node.callee.name === 'URL';
    const parts = isUrl ? this.strings(node.arguments, frame, scopes) : null;
    const url = parts && URL.parse(parts[0], parts[1]);
    return url ? { kind: 'value', value: url.href } : unknown({ frame, node });
  }

  /** The values of arguments that are all strings; null when one isn't, or is a spread. */
  private strings(args: readonly Argument[], frame: ConfigFrame, scopes: readonly Node[]): string[] | null {
    const values = args.map((arg) => (arg.type === 'SpreadElement' ? null : this.evaluate(arg, frame, scopes)));
    return values.every((value) => value?.kind === 'value' && typeof value.value === 'string')
      ? values.map((value) => (value as { value: string }).value)
      : null;
  }

  /**
   * The file `require.resolve('./global-setup')` or `import.meta.resolve('./global-setup.ts')` gives, found from the
   * config's folder, as a path or a file URL; for `require.resolve()` of a package, its name, as a setting that names it
   * directly does. Null when it can't be worked out or isn't there, and undefined for any other call.
   */
  private resolvedPath(call: CallExpression, frame: ConfigFrame, scopes: readonly Node[]): Setting | null | undefined {
    const callee = unwrap(call.callee);
    if (callee.type !== 'MemberExpression' || callee.computed || callee.property.name !== 'resolve') return undefined;
    const { object } = callee;
    const isRequire =
      object.type === 'Identifier' &&
      object.name === 'require' &&
      frame.values.declarationOf('require', scopes) === null;
    // `import.meta` is the only meta property with a `resolve()`.
    const isImportMeta = object.type === 'MetaProperty';
    if (!isRequire && !isImportMeta) return undefined;
    const name = this.strings(call.arguments.slice(0, 1), frame, scopes)?.[0];
    if (name === undefined) return null;
    if (!/^\.\.?[\\/]/.test(name) && !path.isAbsolute(name)) return isRequire ? { kind: 'value', value: name } : null;
    const file = findFile(path.resolve(path.dirname(frame.file), name));
    if (file === null) return null;
    return { kind: 'value', value: isRequire ? file : pathToFileURL(file).href };
  }

  /**
   * A call of `defineConfig()`, `defineProject()` or `mergeConfig()`, or of a Node.js path function such as
   * `path.join(__dirname, 'e2e')`; any other call can't be worked out.
   */
  private call(call: CallExpression, frame: ConfigFrame, scopes: readonly Node[]): Setting {
    const site = { frame, node: call };
    // `require('./jest.base.js')` of a local file, as CommonJS configs build on a shared one, is its default export.
    const required = requiredModule(call);
    const isGlobal = frame.values.declarationOf('require', scopes) === null;
    if (required !== null && isGlobal && /^\.\.?\//.test(required)) {
      return this.fromModule(frame, required, 'default', site) ?? unknown(site);
    }
    const resolved = this.resolvedPath(call, frame, scopes);
    if (resolved !== undefined) return resolved ?? unknown(site);
    const custom = this.framework === 'jest' ? this.nextJestCustom(call, frame, scopes) : null;
    if (custom) return withNextJest(custom, site);
    const origin = this.origin(unwrap(call.callee), frame, scopes);
    const pathFunction = origin && PATH_FUNCTIONS[`${origin.source.replace(/^node:/, '')}.${origin.name}`];
    if (pathFunction) {
      const parts = this.strings(call.arguments, frame, scopes);
      const file = parts && attempt(() => pathFunction(this.root, ...parts));
      return file === null ? unknown(site) : { kind: 'value', value: file };
    }
    const isPackage = origin !== null && (origin.source === '' || !/^[./#]/.test(origin.source));
    const name = isPackage && CONFIG_FUNCTIONS.has(origin.name) ? origin.name : null;
    // A factory, as `createVitestConfig('node')`, gives what it returns, with its parameters bound to the call's
    // arguments. The runner's own `defineConfig` is read as such, also from a workspace package, as Vite's own
    // repository has. When none of the factory can be worked out, the call in the config is the place to point at.
    const factory = name === null ? this.factory(unwrap(call.callee), frame, scopes) : null;
    if (factory) {
      const returned = this.called(factory, call, frame, scopes);
      return returned.kind === 'unknown' ? unknown(site) : returned;
    }
    const { arguments: given } = call;
    const needed = name === 'mergeConfig' ? 2 : 1;
    // Jest exports defineConfig() and mergeConfig() from 30.3; neither takes a project.
    const isJest =
      origin !== null &&
      ['jest', 'jest-config'].includes(origin.source) &&
      name !== 'defineProject' &&
      atLeast(this.version, 30, 3);
    if (
      name === null ||
      (this.framework === 'jest' && !isJest) ||
      given.length < needed ||
      given.some((arg) => arg.type === 'SpreadElement')
    ) {
      return unknown(site);
    }
    const args = given as Expression[];
    if (name === 'mergeConfig') {
      const [base, over] = args.map((arg) => this.evaluate(arg, frame, scopes));
      return mergeDeep(base, over);
    }
    if (this.framework !== 'playwright') {
      // Vitest's and Jest's defineConfig() return the config they are given, or the one a function returns.
      return isFunctionNode(args[0]) ? this.returned(args[0], frame, scopes) : this.evaluate(args[0], frame, scopes);
    }
    // Playwright's defineConfig() merges the configs it is given, each over the ones before it.
    const [first, ...others] = args;
    return others.reduce(
      (merged, arg) => playwrightMerge(merged, this.evaluate(arg, frame, scopes), { frame, node: arg }),
      spread(emptyObject(), this.evaluate(first, frame, scopes), { frame, node: first }),
    );
  }

  /**
   * Where a function a config calls comes from: `name` of `import { name } from 'module'` or
   * `const { name } = require('module')`, `module.name` of a default or namespace import or a `require()`, or a global;
   * null for one the config declares itself.
   */
  private origin(callee: Expression, frame: ConfigFrame, scopes: readonly Node[]): Origin | null {
    const member = callee.type === 'MemberExpression' ? propertyName(callee) : null;
    const base =
      member === null ? callee : unwrap((callee as Extract<Expression, { type: 'MemberExpression' }>).object);
    if (base.type !== 'Identifier') return null;
    const declaration = frame.values.declarationOf(base.name, scopes);
    if (declaration === null) return member === null ? { source: '', name: base.name } : null;
    const source =
      declaration.type === 'VariableDeclarator'
        ? declaration.init && requiredModule(declaration.init)
        : frame.values.importSource(base.name, scopes);
    if (!source) return null;
    if (member !== null) {
      const whole = declaration.type === 'ImportDefaultSpecifier' || declaration.type === 'ImportNamespaceSpecifier';
      return whole || (declaration.type === 'VariableDeclarator' && declaration.id.type === 'Identifier')
        ? { source, name: member }
        : null;
    }
    if (declaration.type === 'ImportSpecifier') return { source, name: exportName(declaration.imported) };
    if (declaration.type !== 'VariableDeclarator' || declaration.id.type !== 'ObjectPattern') return null;
    for (const item of declaration.id.properties) {
      const isBinding = item.type === 'Property' && item.value.type === 'Identifier' && item.value.name === base.name;
      const key = isBinding ? propertyKey(item) : null;
      if (key !== null) return { source, name: key };
    }
    return null;
  }

  /**
   * The custom config of next/jest's `createJestConfig(config)`, where `createJestConfig` is what `nextJest(options)`
   * returns, or of `nextJest(options)(config)`; a function given is called, as next/jest calls it. Null for any other
   * call.
   */
  private nextJestCustom(call: CallExpression, frame: ConfigFrame, scopes: readonly Node[]): Setting | null {
    let callee = unwrap(call.callee);
    let around = scopes;
    if (callee.type === 'Identifier') {
      const constant = frame.values.constantOf(callee.name, scopes);
      if (!constant) return null;
      [callee, around] = [unwrap(constant.init), constant.scopes];
    }
    if (
      callee.type !== 'CallExpression' ||
      !NEXT_JEST.has(this.wholeModule(unwrap(callee.callee), frame, around) ?? '')
    ) {
      return null;
    }
    const given = call.arguments.at(0);
    if (given === undefined) return emptyObject();
    return given.type === 'SpreadElement' ? unknown({ frame, node: given }) : this.config(given, frame, scopes);
  }

  /**
   * The package whose default export an expression is: `require('x')`, or a name declared with `require('x')` or
   * imported with `import name from 'x'`; null for any other.
   */
  private wholeModule(node: Expression, frame: ConfigFrame, scopes: readonly Node[]): string | null {
    if (node.type !== 'Identifier') return requiredModule(node);
    const constant = frame.values.constantOf(node.name, scopes);
    if (constant) return requiredModule(constant.init);
    return frame.values.importedName(node.name, scopes) === 'default'
      ? frame.values.importSource(node.name, scopes)
      : null;
  }

  /**
   * The function a config calls to build its settings: one it declares, or one a local file or a workspace package
   * exports; null for any other, such as one from an installed package.
   */
  private factory(callee: Expression, frame: ConfigFrame, scopes: readonly Node[]): Factory | null {
    if (callee.type !== 'Identifier') return null;
    const imported = frame.values.importedName(callee.name, scopes);
    if (imported === null) {
      const declared = frame.values.functionWithScopes(callee.name, scopes);
      return declared && { ...declared, frame };
    }
    const module = this.open(frame, frame.values.importSource(callee.name, scopes) as string);
    return module && this.exportedFunction(module, imported, new Set([frame, module]));
  }

  /**
   * The function a module exports under a name, written in the module or passed on from another; null for anything
   * else. `seen` holds the modules followed so far, to stop at two that pass the name on to each other.
   */
  private exportedFunction(frame: ConfigFrame, name: string, seen: Set<ConfigFrame>): Factory | null {
    const { program } = frame.parsed;
    const own = ownExport(program, name);
    if (own?.kind === 'specifier' && own.source !== null) {
      const module = this.open(frame, own.source);
      if (!module || seen.has(module)) return null;
      return this.exportedFunction(module, own.local, new Set([...seen, module]));
    }
    const written = own === null ? commonJsExport(program, name) : own.kind === 'default' ? own.value : null;
    const node = written && unwrap(written);
    if (node?.type === 'FunctionDeclaration' || isFunctionNode(node)) return { fn: node, frame, scopes: [program] };
    const local =
      own?.kind === 'variable' || own?.kind === 'function'
        ? name
        : own?.kind === 'specifier'
          ? own.local
          : node?.type === 'Identifier'
            ? node.name
            : null;
    const declared = local === null ? null : frame.values.functionWithScopes(local, [program]);
    return declared && { ...declared, frame };
  }

  /**
   * What a call of a config function returns, with its parameters bound to the call's arguments. Unknown for an async
   * function, which returns a promise, one that calls itself, or a call with a spread argument.
   */
  private called(factory: Factory, call: CallExpression, frame: ConfigFrame, scopes: readonly Node[]): Setting {
    const { fn } = factory;
    const isSpread = call.arguments.some((arg) => arg.type === 'SpreadElement');
    if (fn.async || isSpread || this.calls.some((item) => item.fn === fn)) return unknown({ frame, node: call });
    const args = (call.arguments as Expression[]).map((arg) => this.evaluate(arg, frame, scopes));
    const parameters = new Map<string, Setting>();
    // The call is read from here on, as the defaults of parameters can use the ones before them.
    this.calls.push({ fn, parameters, done: new Map() });
    const inside = [...factory.scopes, fn];
    for (const [index, parameter] of fn.params.entries()) {
      this.bind(parameter, args.at(index) ?? UNDEFINED, parameters, factory.frame, inside);
    }
    // A parameter the function assigns to may hold another value by the time it is read.
    for (const name of assignedNames(fn.body as Node)) {
      if (parameters.has(name)) parameters.set(name, unknown({ frame: factory.frame, node: fn }));
    }
    const setting = this.returned(fn, factory.frame, factory.scopes);
    this.calls.pop();
    return setting;
  }

  /** Binds the names of a parameter to the parts of the setting it takes, as destructuring does. */
  private bind(
    pattern: Node,
    value: Setting,
    names: Map<string, Setting>,
    frame: ConfigFrame,
    scopes: readonly Node[],
  ): void {
    switch (pattern.type) {
      case 'Identifier':
        names.set(pattern.name, value);
        return;
      case 'AssignmentPattern': {
        // A default takes the place of `undefined` only, so a value the scan can't work out stays unknown.
        const isUndefined = value.kind === 'value' && value.value === undefined;
        this.bind(
          pattern.left,
          isUndefined ? this.evaluate(pattern.right, frame, scopes) : value,
          names,
          frame,
          scopes,
        );
        return;
      }
      case 'ObjectPattern':
        for (const property of pattern.properties) {
          // The scan doesn't work out what a rest element or a computed key takes.
          const key = property.type === 'Property' ? propertyKey(property) : null;
          const part = key === null ? unknown({ frame, node: property }) : (child(value, key) ?? UNDEFINED);
          this.bind(property.type === 'Property' ? property.value : property.argument, part, names, frame, scopes);
        }
        return;
      default:
        for (const name of bindingNames(pattern)) names.set(name, unknown({ frame, node: pattern }));
    }
  }

  /** What a config function returns, when it has a single `return` the scan can follow. */
  private returned(fn: FunctionNode, frame: ConfigFrame, scopes: readonly Node[]): Setting {
    const values = returnValues(fn, true);
    if (values?.length !== 1) return unknown({ frame, node: fn });
    const [{ expression, around }] = values;
    return this.evaluate(expression, frame, [...scopes, fn, ...around.filter(isScopeNode)]);
  }
}

/** The config a scanned file uses, read once however many files use it. */
export interface ConfigFile {
  /** The config's absolute path. */
  file: string;
  record: Omit<ConfigRecord, 'projects'>;
  settings: Setting;
}

/** Finds and reads the configs of one scan, and collects what it can't work out in them as diagnostics. */
export class Configs {
  readonly diagnostics: Diagnostic[] = [];
  /** The project root, where the runner is taken to be started. */
  readonly root: string;
  private readonly framework: Framework;
  private readonly readerFor: (fromFile: string) => ModuleReader;
  private readonly inFolders = new Map<string, ConfigFile | null>();
  private readonly files = new Map<string, ConfigFile>();
  private readonly mocha = new Map<string, ConfigFile | null>();
  private readonly used = new Set<ConfigFile>();
  private readonly reported = new Set<string>();
  private readonly version: [number, number] | null;

  constructor(
    root: string,
    framework: Framework,
    readerFor: (fromFile: string) => ModuleReader,
    version: [number, number] | null,
  ) {
    this.root = root;
    this.framework = framework;
    this.readerFor = readerFor;
    this.version = version;
  }

  /**
   * The configs in a file's folder and the folders above it, up to the root, outermost first: in each folder, the one
   * the runner started there would use.
   */
  around(file: string): ConfigFile[] {
    const configs: ConfigFile[] = [];
    for (let folder = path.dirname(file); ; folder = path.dirname(folder)) {
      const config = this.inFolder(folder);
      if (config) configs.unshift(config);
      if (folder === this.root || path.dirname(folder) === folder) return configs;
    }
  }

  /** The config at a path, read once however many files or projects refer to it. */
  at(file: string): ConfigFile {
    let config = this.files.get(file);
    if (!config) {
      config = this.read(file);
      this.files.set(file, config);
    }
    return config;
  }

  /** A path from the root, with `/` separators; `.` for the root itself. */
  relative(file: string): string {
    return path.relative(this.root, file).replaceAll('\\', '/') || '.';
  }

  /** Lists a config in the output, as one that scanned files use. */
  use(config: ConfigFile): void {
    this.used.add(config);
  }

  /** The configs that scanned files use, sorted by path, with the projects `projectsOf` gives each. */
  records(projectsOf: (config: ConfigFile) => ProjectRecord[] | null): ConfigRecord[] {
    // The default sort compares UTF-16 code units, so the order is the same on every machine and locale.
    const byPath = new Map([...this.used].map((config) => [config.record.relativeFilePath, config]));
    return [...byPath.keys()].sort().map((key) => {
      const config = byPath.get(key) as ConfigFile;
      return { ...config.record, projects: projectsOf(config) };
    });
  }

  /** Reports a setting the scan reads but can't work out, once; `key` names it, and `effect` says what the scan does. */
  reportUnknown(setting: Unknown, key: string, effect: string, level: DiagnosticLevel = 'warning'): void {
    const message = `The config's ${key} could not be worked out without running the config, so ${effect}.`;
    this.reportAt(setting.where, key, message, level);
  }

  /**
   * Reports, once, a setting the runner mishandles, where it is written, or on its config when the scan built it from
   * several places; `key` names it.
   */
  reportSetting(setting: { where?: Site }, config: ConfigFile, key: string, message: string): void {
    if (setting.where) this.reportAt(setting.where, key, message);
    else this.reportConfig(config, message);
  }

  private reportAt(where: Site | null, key: string, message: string, level: DiagnosticLevel = 'warning'): void {
    if (where === null) return;
    const { frame, node } = where;
    const id = `${frame.relativeFilePath}\0${node.start}\0${key}`;
    if (this.reported.has(id)) return;
    this.reported.add(id);
    const code = snippet(frame.parsed.source.text.slice(node.start, node.end));
    const found = { ...problem('config-value-unknown', node, message, code), level };
    this.diagnostics.push(toDiagnostic(found, frame.relativeFilePath, frame.parsed.source));
  }

  /** Reports, once, a config the runner reads in a way the scan doesn't follow, or refuses. */
  reportConfig(config: ConfigFile, message: string): void {
    this.reportFile(config.record.relativeFilePath, message);
  }

  /** Reports, once, a file the scan reads runner settings from, such as a package.json script, and can't follow. */
  reportFile(relativeFilePath: string, message: string): void {
    const id = `${relativeFilePath}\0${message}`;
    if (this.reported.has(id)) return;
    this.reported.add(id);
    this.diagnostics.push(fileDiagnostic('config-value-unknown', relativeFilePath, message));
  }

  /**
   * The config Mocha runs with, started in a folder, the root by default: the first `.mocharc` file from there up, or
   * the file `--config` names, joined with the `mocha` key of the nearest package.json, or of the one `--package`
   * names. `false` stands for `--no-config` or `--no-package`, which leave that part out. Null without either.
   */
  mochaConfig(folder = this.root, rcFile?: string | false, manifestFile?: string | false): ConfigFile | null {
    const id = `${folder}\0${rcFile}\0${manifestFile}`;
    if (this.mocha.has(id)) return this.mocha.get(id) as ConfigFile | null;
    let rc = rcFile ? this.at(rcFile) : null;
    let manifest = typeof manifestFile === 'string' ? manifestFile : null;
    for (const above of rcFile === undefined || manifestFile === undefined ? folders(folder) : []) {
      const name =
        rc || rcFile !== undefined ? undefined : CONFIG_FILES.mocha.find((item) => existsSync(path.join(above, item)));
      if (name) rc = this.at(path.join(above, name));
      if (manifest === null && manifestFile === undefined && existsSync(path.join(above, 'package.json'))) {
        manifest = path.join(above, 'package.json');
      }
      if ((rc || rcFile !== undefined) && (manifest || manifestFile !== undefined)) break;
    }
    const key = manifest && manifestKey(manifest, 'mocha') !== undefined ? this.at(manifest) : null;
    const config = rc && key ? joinMochaConfigs(rc, key) : (rc ?? key);
    this.mocha.set(id, config);
    return config;
  }

  /**
   * The config the jasmine command reads, started in the root: the first of `spec/support/jasmine.mjs` (from Jasmine
   * 5), `.json` and `.js` there; null without one.
   */
  jasmineConfig(): ConfigFile | null {
    const names = CONFIG_FILES.jasmine.filter((name) => !name.endsWith('.mjs') || atLeast(this.version, 5, 0));
    const name = names.find((item) => existsSync(path.join(this.root, item)));
    return name ? this.at(path.join(this.root, name)) : null;
  }

  /**
   * The config `cypress run` or `wdio` reads, started in the root without a config named: the first of its config
   * files there; null without one.
   */
  rootConfig(): ConfigFile | null {
    const name = this.names().find((item) => existsSync(path.join(this.root, item)));
    return name ? this.at(path.join(this.root, name)) : null;
  }

  /** The config the runner started in a folder would use; null when the folder has none. */
  inFolder(folder: string): ConfigFile | null {
    let config = this.inFolders.get(folder);
    if (config === undefined) {
      // The runners take a config that exists, without checking that it is a file they can read.
      if (this.framework === 'jest') {
        config = this.jestConfigIn(folder);
      } else {
        const name = this.names().find((item) => existsSync(path.join(folder, item)));
        config = name ? this.at(path.join(folder, name)) : null;
      }
      this.inFolders.set(folder, config);
    }
    return config;
  }

  /**
   * Config file names, in the order the runner looks for them; Jest reads `.cts` from 30.0 and `.mts` from 30.4,
   * Cypress `.mts` and `.cts` from 16.5.
   */
  private names(): string[] {
    if (this.framework === 'jest') {
      return CONFIG_FILES.jest.filter(
        (name) =>
          (!name.endsWith('.cts') || atLeast(this.version, 30, 0)) &&
          (!name.endsWith('.mts') || atLeast(this.version, 30, 4)),
      );
    }
    if (this.framework === 'cypress') {
      return CONFIG_FILES.cypress.filter(
        (name) => (!name.endsWith('.mts') && !name.endsWith('.cts')) || atLeast(this.version, 16, 5),
      );
    }
    return CONFIG_FILES[this.framework];
  }

  /**
   * The config Jest takes in a folder: a `jest.config` file, else the `package.json` with a `jest` key, which from 30.0
   * may be the path to the config. A `package.json` without one is a config only in the root, as Jest started there
   * reads it; below the root it is a package, whose tests the root's config runs. Jest refuses to start with more than
   * one config in the folder, which is reported.
   */
  private jestConfigIn(folder: string, anyManifest = false): ConfigFile | null {
    const names = this.names().filter((item) => existsSync(path.join(folder, item)));
    const manifest = path.join(folder, 'package.json');
    const key = existsSync(manifest) ? manifestKey(manifest) : undefined;
    const KEY = 'the jest key in package.json';
    if (key !== undefined) names.push(KEY);
    if (names.length > 1) {
      const listed = `${names.slice(0, -1).join(', ')} and ${names.at(-1) as string}`;
      const message = `Jest finds more than one config in this folder, ${listed}, and refuses to start; the scan reads ${names[0]}.`;
      const relativeFilePath = this.relative(path.join(folder, names[0]));
      if (!this.reported.has(`${relativeFilePath}\0${message}`)) {
        this.reported.add(`${relativeFilePath}\0${message}`);
        this.diagnostics.push(fileDiagnostic('config-value-unknown', relativeFilePath, message));
      }
    }
    if (names.length > 0 && names[0] !== KEY) return this.at(path.join(folder, names[0]));
    if (typeof key === 'string' && atLeast(this.version, 30, 0)) return this.at(path.resolve(folder, key));
    return key !== undefined || ((anyManifest || folder === this.root) && existsSync(manifest))
      ? this.at(manifest)
      : null;
  }

  /**
   * Whether `config` is a root `package.json` without a `jest` key, used only when no explicit Jest config exists in a
   * sub-package above a file.
   */
  isUnconfiguredJestRoot(config: ConfigFile): boolean {
    return config.file === path.join(this.root, 'package.json') && manifestKey(config.file) === undefined;
  }

  /**
   * The config Jest finds for a folder its `projects` names: from the folder up to the root, the first `jest.config`
   * file or `package.json`, which Jest reads there also without a `jest` key.
   */
  projectConfig(folder: string): ConfigFile | null {
    for (let current = folder; ; current = path.dirname(current)) {
      const config = this.jestConfigIn(current, true);
      if (config || current === this.root || path.dirname(current) === current) return config;
    }
  }

  private read(file: string): ConfigFile {
    const relativeFilePath = path.relative(this.root, file).replaceAll('\\', '/');
    const unreadable = (diagnostic: Diagnostic): ConfigFile => {
      this.diagnostics.push(diagnostic);
      return { file, record: { relativeFilePath, extends: [] }, settings: { kind: 'unknown', where: null } };
    };
    const none = 'so the scan reads none of its settings.';
    let code: string;
    try {
      code = readFileSync(file, 'utf8');
    } catch (error) {
      const message = `The config could not be read: ${readFailure(error)}, ${none}`;
      return unreadable(fileDiagnostic('config-value-unknown', relativeFilePath, message));
    }
    if (/\.(jsonc?|ya?ml|toml)$/.test(file)) {
      let value: Value;
      try {
        // Mocha reads `.mocharc.json` with comments too.
        const comments = file.endsWith('.jsonc') || path.basename(file).startsWith('.mocharc');
        value = /\.ya?ml$/.test(file)
          ? readYaml(code)
          : file.endsWith('.toml')
            ? readToml(code)
            : (JSON.parse(comments ? withoutJsonComments(code) : code) as Value);
      } catch (error) {
        const at = error instanceof YamlError || error instanceof TomlError ? ` on line ${error.line}` : '';
        const message = `The config could not be parsed${at}: ${(error as Error).message}, ${none}`;
        return unreadable(fileDiagnostic('config-value-unknown', relativeFilePath, message));
      }
      // Jest reads a package.json without a `jest` key as an empty config, and Mocha one without a `mocha` key.
      const settings = path.basename(file) === 'package.json' ? manifestKeyOf(value, this.framework) : value;
      return { file, record: { relativeFilePath, extends: [] }, settings: fromValue(settings ?? {}) };
    }
    const parsed = parseFile(relativeFilePath, code);
    if (parsed.error) {
      const { message, start, end } = parsed.error;
      const found = problem(
        'config-value-unknown',
        { start, end },
        `The config could not be parsed: ${message}, ${none}`,
        snippet(parsed.source.text.slice(start, end)) || null,
      );
      return unreadable(toDiagnostic(found, relativeFilePath, parsed.source));
    }
    const frame = { parsed, values: new Values(), relativeFilePath, file, readModule: this.readerFor(file) };
    const config = new ConfigCode(frame, this.framework, this.root, this.version);
    let settings: Setting | null;
    try {
      // WebdriverIO's config is the module's `config` export.
      const name = this.framework === 'webdriverio' ? 'config' : 'default';
      settings = config.exported(frame, name, { frame, node: parsed.program });
    } catch (error) {
      // The scan runs none of the project's code, so what fails here is its own and throws an Error.
      const raw = (error as Error).message;
      const message = `Reading the config failed unexpectedly: ${raw.replaceAll(this.root, '.')}, ${none}`;
      return unreadable(fileDiagnostic('internal-error', relativeFilePath, message));
    }
    if (settings === null) {
      const message = `The config has no ${this.framework === 'webdriverio' ? '`config`' : 'default'} export the scan can find, ${none}`;
      return unreadable(fileDiagnostic('config-value-unknown', relativeFilePath, message));
    }
    return { file, record: { relativeFilePath, extends: config.followed }, settings };
  }
}

/** The `jest` or `mocha` key of a package.json; undefined when it has none, or can't be read. */
function manifestKey(file: string, framework: Framework = 'jest'): Value {
  try {
    return manifestKeyOf(JSON.parse(readFileSync(file, 'utf8')) as Value, framework);
  } catch {
    return undefined;
  }
}

/** Mocha's options that take a list, which it joins across a `.mocharc` file and package.json. */
const MOCHA_LISTS = new Set([
  'extension',
  'file',
  'global',
  'ignore',
  'exclude',
  'node-option',
  'reporter-option',
  'require',
  'spec',
  'watch-files',
  'watch-ignore',
]);

/**
 * A `.mocharc` file and the `mocha` key of a package.json as Mocha joins them: a list option is the file's items and
 * then the package.json's, a single value counting as a list of one; for any other key the file's value wins (checked
 * with Mocha 10.8.2, 11.7.5 and 12.0.3).
 */
function joinMochaConfigs(rc: ConfigFile, key: ConfigFile): ConfigFile {
  const record = { ...rc.record, extends: [...rc.record.extends, key.record.relativeFilePath] };
  if (rc.settings.kind !== 'object' || key.settings.kind !== 'object') return { ...rc, record };
  const keys = new Map([...key.settings.keys, ...rc.settings.keys]);
  for (const name of MOCHA_LISTS) {
    const [first, second] = [rc.settings.keys.get(name), key.settings.keys.get(name)];
    if (!first || !second) continue;
    const items = (setting: Setting) => (setting.kind === 'list' ? setting.items : [setting]);
    keys.set(name, { kind: 'list', items: [...items(first), ...items(second)] });
  }
  return { ...rc, record, settings: { kind: 'object', keys, rest: rc.settings.rest } };
}

/**
 * The `jest` or `mocha` key of a parsed package.json, by the framework; undefined for a value the runner reads as no
 * config, as `false` or `""` are.
 */
function manifestKeyOf(packageJson: Value, framework: Framework = 'jest'): Value {
  const key = (packageJson as Record<string, Value> | null)?.[framework === 'mocha' ? 'mocha' : 'jest'];
  if (!key) return undefined;
  return key;
}

/**
 * JSON text without `//` and `/* *\/` comments outside strings, as Mocha reads `.mocharc.jsonc`; a comment becomes
 * spaces, so the parser's positions stay right.
 */
function withoutJsonComments(text: string): string {
  return text.replaceAll(
    /("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (match, string: string | undefined) => string ?? match.replaceAll(/[^\n]/g, ' '),
  );
}

/** A JSON text's value; null when it isn't JSON. */
function attemptJson(text: string): { json: Value } | null {
  try {
    return { json: JSON.parse(text) as Value };
  } catch {
    return null;
  }
}
