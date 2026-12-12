import type { Argument, CallExpression, Expression, Node, Program, VariableDeclarator } from 'oxc-parser';
import { childNodes, isFunctionNode, propertyKey, propertyName, unwrap, type FunctionNode } from '../ast.ts';
import type {
  Adapter,
  ApiCall,
  CallContext,
  Condition,
  Details,
  Mode,
  ModuleReader,
  Problem,
  RunSettings,
  Span,
  State,
} from '../model.ts';
import { snippet } from '../source.ts';
import type { Annotation, HookCounts } from '../types.ts';
import {
  allDeclarators,
  bindAll,
  exportName,
  followImport,
  followModule,
  mismatchedFor,
  moduleImports,
  ModuleFunctions,
  requiredModule,
  type Exported,
  type FollowImport,
  type Framework,
  type ModuleImport,
  type TestObjects,
} from './bindings.ts';
import {
  atLeast,
  boundMembers,
  findFunction,
  hookFunction,
  isTestName,
  isTitleLiteral,
  localTestObject,
  hasDeclarationArguments,
  looksLikeDeclaration,
  mayDeclareTests,
  mayHoldTestObject,
  namedFunction,
  origin,
  problem,
  readChain,
  destructuredNames,
  takesWhole,
  readCondition,
  readCount,
  readOptions,
  readReason,
  readStrings,
  readTitle,
  refused,
  returnedFunction,
  returnedTestObject,
  text,
  unresolvedOption,
  unresolvedOptions,
  type Chain,
  type FileContext,
  type Link,
  type OptionValue,
  wrappedFunction,
} from './common.ts';

/**
 * What `@playwright/test` exports besides `test` and `expect`, which its `test.js` assigns onto the original `test`
 * function: library calls such as `playwright.chromium.launch()`, not tests.
 */
const MODULE_EXPORTS = new Set([
  'defineConfig',
  'mergeTests',
  'mergeExpects',
  'chromium',
  'firefox',
  'webkit',
  'selectors',
  'devices',
  'errors',
  'request',
  '_electron',
  '_android',
]);

const MISMATCHED_SOURCES = new Set(['vitest', '@jest/globals', 'mocha', 'node:test', 'bun:test']);

// Maps rather than object literals, so names such as `constructor` don't match inherited properties.
const DESCRIBES = new Map<string, { only?: boolean; state?: State; mode?: Mode }>([
  ['describe', {}],
  ['describe.only', { only: true }],
  ['describe.skip', { state: 'skip' }],
  ['describe.fixme', { state: 'fixme' }],
  ['describe.serial', { mode: 'serial' }],
  ['describe.serial.only', { mode: 'serial', only: true }],
  ['describe.parallel', { mode: 'parallel' }],
  ['describe.parallel.only', { mode: 'parallel', only: true }],
]);

const HOOKS = new Set(['beforeEach', 'afterEach', 'beforeAll', 'afterAll']);

/** The state each declaring member sets. */
const STATES = new Map<string, State>([
  ['skip', 'skip'],
  ['fixme', 'fixme'],
  ['fail', 'expectedToFail'],
  ['fail.only', 'expectedToFail'],
]);
const TEST_DECLARATIONS = new Set(['', 'only', ...STATES.keys()]);

/** Members of `test` that are known but don't declare or modify tests. */
const OTHER_MEMBERS = new Set(['use', 'slow', 'setTimeout', 'extend']);
/** Members that set how the tests run where they are called. */
const RUN_MEMBERS = new Set(['slow', 'setTimeout']);

/** First members of chains that never declare a test, even when Playwright refuses the rest of the chain. */
const NOT_DECLARING = new Set(['step', 'abort', ...HOOKS, ...OTHER_MEMBERS]);

/** First members that show a name imported from a local file is used as Playwright's `test`. */
const TEST_MEMBERS = new Set(['describe', 'only', 'skip', 'fixme', 'fail', 'step', ...HOOKS]);

/** Where a chain's names are looked up. */
type Lookup = Pick<CallContext, 'scopes' | 'inBody' | 'returnsOf'>;

/** The members of `test` a value chosen at run time holds either way: those both have, if both are the same kind. */
function sharedMembers(a: string[] | null, b: string[] | null): string[] | null {
  if (!a || !b || (a[0] === 'describe') !== (b[0] === 'describe')) return null;
  const differs = a.findIndex((name, index) => b[index] !== name);
  return differs === -1 ? a : a.slice(0, differs);
}

/** Calls that need a newer Playwright than the oldest supported one. */
const ADDED_IN = new Map<string, [number, number]>([
  ['fail.only', [1, 49]],
  ['step.skip', [1, 50]],
  ['abort', [1, 60]],
]);

/** The version that added the details of tests and describes, `{ tag, annotation }`, and `test.fail(title, body)`. */
const DETAILS_ADDED_IN: [number, number] = [1, 42];

function isPlaywrightSource(source: string): boolean {
  return (
    source === '@playwright/test' ||
    source === 'playwright/test' ||
    source.startsWith('@playwright/experimental-ct-') ||
    // Files generated from Gherkin features import Playwright's `test` from playwright-bdd, which extends it.
    source === 'playwright-bdd'
  );
}

/** The names a file binds to Playwright's `test`, its namespace and `mergeTests`. */
class PlaywrightBindings implements TestObjects {
  readonly testNames = new Set<string>();
  /** The package's original test function also carries exports such as defineConfig; extended tests do not. */
  readonly moduleTests = new Set<string>();
  readonly namespaces = new Set<string>();
  readonly mergeTestsNames = new Set<string>();
  /** The import specifiers and declarators that bind those names, to tell them from local names that shadow them. */
  readonly declarations = new Set<Node>();
  readonly mismatches: Problem[] = [];
  /** Names imported from other modules, which may be test objects there. */
  private readonly imported: Map<string, ModuleImport>;
  private readonly follow: FollowImport;
  /** The module's functions and the variables they may build test objects in; see `ModuleFunctions`. */
  private readonly functions: ModuleFunctions;
  private readonly isSource: (source: string) => boolean;

  constructor(
    program: Program,
    follow: FollowImport,
    isMismatched: (source: string) => boolean,
    isSource: (source: string) => boolean = isPlaywrightSource,
  ) {
    this.isSource = isSource;
    this.imported = moduleImports(program, (source) => isSource(source) || isMismatched(source));
    this.follow = follow;
    this.functions = new ModuleFunctions(program, this.imported, follow);
    for (const statement of program.body) {
      if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') continue;
      const source = statement.source.value;
      if (isMismatched(source)) {
        this.mismatches.push(
          problem('framework-mismatch', statement, `The file imports '${source}', but the scan is for Playwright.`),
        );
      }
      if (!isSource(source)) continue;
      for (const specifier of statement.specifiers) {
        this.declarations.add(specifier);
        if (specifier.type === 'ImportNamespaceSpecifier') {
          this.namespaces.add(specifier.local.name);
        } else if (specifier.type === 'ImportDefaultSpecifier') {
          this.testNames.add(specifier.local.name);
          this.moduleTests.add(specifier.local.name);
        } else if (exportName(specifier.imported) === 'test') {
          this.testNames.add(specifier.local.name);
          this.moduleTests.add(specifier.local.name);
        } else if (exportName(specifier.imported) === 'mergeTests') {
          this.mergeTestsNames.add(specifier.local.name);
        }
      }
    }
    const declarators = allDeclarators(program);
    bindAll(declarators, (declarator) => {
      const bound = this.bind(declarator);
      if (bound) this.declarations.add(declarator);
      return bound;
    });
    this.functions.keep(declarators.filter((declarator) => !this.declarations.has(declarator)));
  }

  isTestName(name: string): boolean {
    return this.testNames.has(name) || this.importsTestObject(name) || this.holdsTestObject(name);
  }

  /**
   * `followsCalls` is cleared where a call is not followed to what it returns: while the names are bound, so that only
   * a value asked about is followed, as following reads other modules, and in the scanned file, whose calls the walk
   * follows in their scopes.
   */
  isTestObject(expression: Expression, followsCalls = true): boolean {
    const node = unwrap(expression);
    switch (node.type) {
      case 'Identifier':
        return (
          this.testNames.has(node.name) ||
          this.importsTestObject(node.name) ||
          (followsCalls && this.holdsTestObject(node.name))
        );
      case 'MemberExpression':
        return propertyName(node) === 'test' && this.isModule(node.object);
      case 'ConditionalExpression': {
        const branches = [node.consequent, node.alternate].map((expression) => ({
          expression,
          isObject: this.isTestObject(expression, followsCalls),
        }));
        // Keep inference through unknown factories, but a known member such as describe or skip is not an object.
        return (
          branches.some((branch) => branch.isObject) &&
          branches.every(({ expression, isObject }) => {
            if (isObject) return true;
            const chain = readChain(expression);
            return !chain || chain.links.length === 0 || !this.isTestObject(chain.base, followsCalls);
          })
        );
      }
      case 'CallExpression': {
        const callee = unwrap(node.callee);
        if (callee.type === 'MemberExpression' && propertyName(callee) === 'extend') {
          return this.isTestObject(callee.object, followsCalls);
        }
        // `mergeTests(a, b)`, or `defineBrokerTest()`, a function that returns a test object.
        return callee.type === 'Identifier'
          ? this.mergeTestsNames.has(callee.name) || (followsCalls && this.returnsTestObject(callee.name))
          : callee.type === 'MemberExpression' && propertyName(callee) === 'mergeTests' && this.isModule(callee.object);
      }
      default:
        return false;
    }
  }

  returnsTestObject(name: string): boolean {
    return this.functions.returnsTestObject(name, (expression) => this.isTestObject(expression));
  }

  private holdsTestObject(name: string): boolean {
    return this.functions.holdsTestObject(name, (expression) => this.isTestObject(expression));
  }

  reexports(source: string, imported: string, exported: Exported): boolean {
    if (!this.isSource(source)) return this.follow(source, imported, exported);
    return exported === 'test object' && (imported === 'test' || imported === 'default');
  }

  /** Whether a name is imported from another module that exports it as a test object, as `base` from './base'. */
  private importsTestObject(name: string): boolean {
    const from = this.imported.get(name);
    return from !== undefined && this.follow(from.source, from.imported);
  }

  /** Whether an expression is the Playwright module object, from a namespace import or `require`. */
  isModule(expression: Expression): boolean {
    const node = unwrap(expression);
    if (node.type === 'Identifier') return this.namespaces.has(node.name);
    const module = requiredModule(node);
    return module !== null && this.isSource(module);
  }

  private bind(declarator: VariableDeclarator): boolean {
    const { id, init } = declarator;
    if (!init) return false;
    if (id.type === 'Identifier') {
      if (this.isModule(init)) {
        this.namespaces.add(id.name);
        // `require('@playwright/test')` returns the module, which is Playwright's `test` function itself.
        const node = unwrap(init);
        if (requiredModule(init) !== null || (node.type === 'Identifier' && this.testNames.has(node.name))) {
          this.testNames.add(id.name);
        }
        return true;
      }
      if (this.isTestObject(init, false)) {
        this.testNames.add(id.name);
        const node = unwrap(init);
        if (node.type === 'Identifier' && this.moduleTests.has(node.name)) this.moduleTests.add(id.name);
        return true;
      }
      return false;
    }
    if (id.type !== 'ObjectPattern' || !this.isModule(init)) return false;
    for (const property of id.properties) {
      if (property.type === 'RestElement' || property.value.type !== 'Identifier') continue;
      const key = propertyKey(property);
      if (key === 'test') {
        this.testNames.add(property.value.name);
        this.moduleTests.add(property.value.name);
      }
      if (key === 'mergeTests') this.mergeTestsNames.add(property.value.name);
    }
    return true;
  }
}

export class PlaywrightAdapter implements Adapter {
  readonly problems: Problem[];
  readonly fileTags: string[] = [];
  readonly fileTagSpans: Span[] = [];
  readonly usesGlobals = false;
  private readonly file: FileContext;
  private readonly readModule: ModuleReader | null;
  private readonly bindings: PlaywrightBindings;
  private readonly imports: Map<string, ModuleImport>;
  private readonly followed = new Map<string, { exported: boolean; problem: Problem | null }>();
  private readonly reported = new Set<string>();
  private readonly refusedRests = new Set<Node>();
  /** Variables and names of functions read as test objects on trust, each reported once. */
  private readonly assumed = new Set<Node | string>();
  private readonly aliases = new Map<Node, string[] | null>();
  /** Playwright as followed modules are read, with the modules that are another runner's for this file's reader. */
  private readonly framework: Framework;

  constructor(
    program: Program,
    file: FileContext,
    readModule: ModuleReader | null,
    testPackages?: ReadonlySet<string>,
  ) {
    this.file = file;
    this.readModule = readModule;
    const isSource = testPackages?.size
      ? (source: string) => isPlaywrightSource(source) || testPackages.has(source)
      : isPlaywrightSource;
    const mismatched = testPackages?.size
      ? new Set([...MISMATCHED_SOURCES].filter((source) => !testPackages.has(source)))
      : MISMATCHED_SOURCES;
    const isMismatched = mismatchedFor(mismatched, readModule);
    this.framework = {
      name: 'Playwright',
      isSource,
      isMismatched,
      testObjects: (followedProgram, follow) => new PlaywrightBindings(followedProgram, follow, isMismatched, isSource),
    };
    // A test object the file builds from an imported one, as in `const test = base.extend({...})`, is followed
    // quietly: a call through the import itself is what reports an import that can't be followed.
    const followed = new Map<string, boolean>();
    this.bindings = new PlaywrightBindings(
      program,
      (source, imported, exported = 'test object') => {
        const key = `${source}\0${exported}\0${imported}`;
        if (!followed.has(key)) {
          followed.set(key, followModule(source, imported, readModule, this.framework, exported).exported);
        }
        return followed.get(key) === true;
      },
      isMismatched,
      isSource,
    );
    this.problems = [...this.bindings.mismatches];
    this.imports = moduleImports(program, (source) => isSource(source) || isMismatched(source));
  }

  classify(call: CallExpression, context: CallContext): ApiCall | null {
    const chain = readChain(call.callee);
    const links = chain ? this.testLinks(chain, call.arguments, context) : null;
    if (!links) return null;
    const names = links.map((link) => link.name);
    const key = names.join('.');
    if (
      MODULE_EXPORTS.has(names[0]) &&
      chain &&
      (this.bindings.isModule(chain.base) ||
        (chain.base.type === 'Identifier' && this.bindings.moduleTests.has(chain.base.name)))
    ) {
      return { kind: 'other' };
    }
    const addedIn = ADDED_IN.get(key);
    if (addedIn && !atLeast(this.file.version, ...addedIn)) {
      return this.invalid(call, names, `needs Playwright ${addedIn.join('.')} or newer`, context);
    }
    if (names[0] === 'info') return this.annotationsPush(call, links, context);
    if ((key === 'step' || key === 'step.skip') && context.inTest && call.arguments.length > 0) {
      return this.step(call, key === 'step.skip', context);
    }
    if (names[0] === 'expect' || names[0] === 'step' || key === 'abort') return { kind: 'other' };
    if (links.some((link) => link.args ?? link.template)) {
      return this.invalid(call, names, "is not part of Playwright's API", context);
    }
    if (TEST_DECLARATIONS.has(key)) {
      return this.testCall(call, key, context);
    }
    const describe = DESCRIBES.get(key);
    if (describe && call.arguments.length === 3 && !atLeast(this.file.version, ...DETAILS_ADDED_IN)) {
      const callee = snippet(text(this.file, call.callee));
      const message = `${callee}(title, details, body) needs Playwright 1.42 or newer; the call throws, so Playwright fails to load the file and runs no tests at all.`;
      return refused(call, problem('invalid-chain', call, message, callee), context, () =>
        this.describeCall(call, describe, context),
      );
    }
    if (describe) return this.describeCall(call, describe, context);
    if (key === 'describe.configure') return this.configure(call, context);
    if (HOOKS.has(key)) {
      const fn = hookFunction(this.file, context.scopes, call.arguments);
      this.checkFixtureArguments(fn);
      return {
        kind: 'hook',
        name: key as keyof HookCounts,
        fn,
        testContext: null,
        fixtures: destructuredNames(fn, 0),
        takesAllFixtures: takesWhole(fn, 0),
      };
    }
    if (RUN_MEMBERS.has(key)) return this.runSetting(call, key, context);
    if (key === 'extend') this.checkExtendFixtures(call, context);
    if (OTHER_MEMBERS.has(key)) return { kind: 'other' };
    return this.invalid(call, names, "is not part of Playwright's API", context);
  }

  /**
   * The links after the `test` object, or null when the chain doesn't start from Playwright's `test`. An import that
   * can't be followed is reported only outside test and hook bodies, where a call can declare tests.
   */
  private testLinks(chain: Chain, args: readonly Argument[], lookup: Lookup): Link[] | null {
    const links = this.linksFromTest(chain, args, lookup);
    if (!links) return null;
    // A test object derived inline, as in `base.extend({ ... }).describe(...)`.
    return links.slice(links.findLastIndex((link) => link.name === 'extend' && link.args) + 1);
  }

  private linksFromTest(chain: Chain, args: readonly Argument[], lookup: Lookup): Link[] | null {
    const { base, links } = chain;
    const { scopes, inBody } = lookup;
    const withMembers = (members: string[]) => [
      ...members.map((name) => ({ name, args: null, template: null })),
      ...links,
    ];
    if (base.type === 'ConditionalExpression' || base.type === 'LogicalExpression') {
      const members = this.members(base, lookup);
      return members && withMembers(members);
    }
    if (base.type === 'Identifier') {
      // A local variable or parameter with the same name, such as `(test) => test.result()`, is not Playwright's.
      const declaration = this.file.values.declarationOf(base.name, scopes);
      const bound = declaration !== null && this.bindings.declarations.has(declaration);
      const local = declaration !== null && this.imports.get(base.name)?.node === declaration;
      const alias =
        declaration?.type === 'VariableDeclarator' && !bound && !local
          ? this.alias(declaration, base.name, lookup)
          : null;
      // The module from `require()` is both the namespace and `test`, so `pw.test(...)` reads as the namespace.
      if (bound && this.bindings.namespaces.has(base.name) && links[0]?.name === 'test' && !links[0].args) {
        return links.slice(1);
      }
      if (bound && this.bindings.testNames.has(base.name)) return links;
      if (alias) return withMembers(alias);
      if (
        local &&
        this.worthFollowing(base.name, links, args) &&
        this.follow(base.name, !inBody && mayDeclareTests(base.name, links))
      ) {
        return links;
      }
      return declaration !== null && !bound && this.assumeLocal(declaration, base.name, links, args) ? links : null;
    }
    if (this.bindings.isModule(base) && links[0]?.name === 'test' && !links[0].args) return links.slice(1);
    const members = base.type === 'CallExpression' ? this.returned(base, links, args, lookup) : null;
    return members && withMembers(members);
  }

  /**
   * The members of `test` a call returns: none for a test object, as `conditionalTest({ min: 22 })` may return, or
   * those of a describe function. As for a variable chosen by a condition, only the members all its values have apply.
   * When the function can't be found, a call named like a test object is read as one on trust, with a warning.
   */
  private returned(call: CallExpression, links: Link[], args: readonly Argument[], lookup: Lookup): string[] | null {
    const callee = unwrap(call.callee);
    if (callee.type !== 'Identifier') return null;
    const returns = lookup.returnsOf(callee.name, lookup.scopes);
    if (returns) return returnedFunction(returns, sharedMembers);
    if (!isTestName(callee.name) || !this.looksLikeTest(links, args)) return null;
    if (!this.assumed.has(callee.name)) {
      this.assumed.add(callee.name);
      this.problems.push(returnedTestObject(this.file, call));
    }
    return [];
  }

  testFunction(expression: Expression, scopes: readonly Node[], returnsOf: CallContext['returnsOf']): string[] | null {
    return this.members(expression, { scopes, inBody: false, returnsOf });
  }

  /** Whether a local variable is read as a test object it could be; see `localTestObject`. */
  private assumeLocal(declaration: Node, name: string, links: Link[], args: readonly Argument[]): boolean {
    if (declaration.type !== 'VariableDeclarator' || !mayHoldTestObject(declaration) || !isTestName(name)) return false;
    if (declaration.id.type !== 'Identifier') return false;
    if (!this.looksLikeTest(links, args)) return false;
    if (!this.assumed.has(declaration)) {
      this.assumed.add(declaration);
      this.problems.push(localTestObject(this.file, name, declaration));
    }
    return true;
  }

  private looksLikeTest(links: Link[], args: readonly Argument[]): boolean {
    return links.length === 0 ? looksLikeDeclaration(args) : TEST_MEMBERS.has(links[0].name);
  }

  /**
   * Whether a call through an imported name is worth following to the module: shaped like a test, a direct call with a
   * title of any kind and a body, as `test(TITLES.fill, fn)`, or such a call through any member of a name that reads
   * like a test function, as `it.effect('title', fn)` on a test object that a package extends. What the name is gets
   * decided there, so it doesn't depend on which call comes first.
   */
  private worthFollowing(name: string, links: Link[], args: readonly Argument[]): boolean {
    return (
      this.looksLikeTest(links, args) || ((links.length === 0 || isTestName(name)) && hasDeclarationArguments(args))
    );
  }

  /**
   * The members of `test` a variable holds: those of a describe function, as in `const serialDescribe =
   * test.describe.serial`, none for a test object a function returns, and the member `name` takes when it is
   * destructured, as in `const { beforeEach } = test`. Playwright binds every member to its test object, so a
   * destructured one works as it does on the object; a test object built with a destructured `extend` is not followed.
   */
  private alias(declarator: VariableDeclarator, name: string, lookup: Lookup): string[] | null {
    const destructured = boundMembers(declarator.id, name);
    if (!destructured) return null;
    const init = declarator.init ? unwrap(declarator.init) : null;
    if (destructured.length > 0 && TEST_MEMBERS.has(destructured[0]) && init?.type === 'Identifier') {
      const imported = this.imports.get(init.name);
      if (
        imported?.node === this.file.values.declarationOf(init.name, lookup.scopes) &&
        !this.follow(init.name, !lookup.inBody)
      ) {
        return null;
      }
    }
    let members = this.aliases.get(declarator);
    if (members === undefined) {
      // Set first, so a variable defined through itself ends the lookup.
      this.aliases.set(declarator, null);
      members = declarator.init ? this.members(declarator.init, lookup) : null;
      this.aliases.set(declarator, members);
    }
    return members && [...members, ...destructured];
  }

  /** The members of `test` a value holds: none for a test object, or those of a declaring function. */
  private members(expression: Expression, lookup: Lookup): string[] | null {
    const choices = this.choices(expression, lookup);
    if (!choices || choices.mayBeOther || choices.members.length === 0) return null;
    return choices.members.slice(1).reduce<string[] | null>(sharedMembers, choices.members[0]);
  }

  /** Function-valued branches stay distinct until a logical fallback rules out non-functions. */
  private choices(expression: Expression, lookup: Lookup): { members: string[][]; mayBeOther: boolean } | null {
    const node = unwrap(expression);
    if (node.type === 'ConditionalExpression') {
      const [yes, no] = [this.choices(node.consequent, lookup), this.choices(node.alternate, lookup)];
      if (!yes || !no) return null;
      return { members: [...yes.members, ...no.members], mayBeOther: yes.mayBeOther || no.mayBeOther };
    }
    if (node.type === 'LogicalExpression') {
      const [left, right] = [this.choices(node.left, lookup), this.choices(node.right, lookup)];
      const isFunction = left !== null && !left.mayBeOther;
      if (node.operator === '&&') return isFunction ? right : { members: right?.members ?? [], mayBeOther: true };
      if (isFunction) return left;
      return {
        members: [...(left?.members ?? []), ...(right?.members ?? [])],
        mayBeOther: right?.mayBeOther ?? true,
      };
    }
    if (this.bindings.isTestObject(node, false)) return { members: [[]], mayBeOther: false };
    const chain = readChain(node);
    if (!chain || chain.links.some((link) => link.args ?? link.template)) return null;
    const members = this.testLinks(chain, [], lookup)?.map((link) => link.name);
    return members && (TEST_DECLARATIONS.has(members.join('.')) || DESCRIBES.has(members.join('.')))
      ? { members: [members], mayBeOther: false }
      : null;
  }

  /** Follows the import of `name` once, and reports it once when it can't be followed and `report` is set. */
  private follow(name: string, report: boolean): boolean {
    const imported = this.imports.get(name) as ModuleImport;
    let result = this.followed.get(name);
    if (!result) {
      result = followImport(name, imported, this.readModule, this.file, this.framework);
      this.followed.set(name, result);
      if (result.exported) {
        this.bindings.testNames.add(name);
        this.bindings.declarations.add(imported.node);
      }
    }
    if (report && result.problem && !this.reported.has(name)) {
      this.reported.add(name);
      this.problems.push(result.problem);
    }
    return result.exported;
  }

  /** Whether an argument is, or works out to, a string, as a title is. Spread arguments are handled before. */
  private isTitle(node: Argument, context: CallContext): boolean {
    if (isTitleLiteral(node)) return true;
    const resolved = this.file.values.resolve(node as Expression, context.scopes);
    return resolved.ok && typeof resolved.value === 'string';
  }

  /** A chain Playwright refuses; one that starts like a declaration also declares a plain test or describe. */
  private invalid(call: CallExpression, names: string[], reason: string, context: CallContext): ApiCall {
    const callee = snippet(text(this.file, call.callee));
    const refusal = problem('invalid-chain', call, `${callee} ${reason}.`, callee);
    return refused(call, refusal, context, () => {
      if (NOT_DECLARING.has(names[0])) return { kind: 'other' };
      return names.includes('describe') ? this.describeCall(call, {}, context) : this.testCall(call, '', context);
    });
  }

  private testCall(call: CallExpression, key: string, context: CallContext): ApiCall {
    const args = call.arguments;
    const [first, last] = [args.at(0), args.at(-1)];
    const declarationOnly = key === '' || key === 'only' || key === 'fail.only';
    let declares: boolean;
    if (args.some((arg) => arg.type === 'SpreadElement')) {
      // test(...args) can only be read as a test with an unknown title.
      declares = true;
    } else if (args.length < 2 || args.length > 3 || isFunctionNode(first)) {
      declares = false;
    } else if (declarationOnly) {
      // The body may be a function passed by name.
      declares = true;
    } else {
      // skip, fixme and fail: (title, body) declares a test, (condition, description) changes the state of others.
      // Playwright tells them apart by whether the last argument is a function, passed by name or not.
      declares =
        isFunctionNode(last) ||
        namedFunction(this.file, context.scopes, last) !== null ||
        (this.isTitle(args[0], context) && !this.isTitle(args[args.length - 1], context));
    }
    const hasDetails = atLeast(this.file.version, ...DETAILS_ADDED_IN);
    // Before Playwright 1.42, which reads the details of a test, nothing checks that a test has a body.
    const isBodyless = !declares && declarationOnly && !hasDetails && args.length === 1 && !isFunctionNode(first);
    if (!declares && declarationOnly && !isBodyless) {
      const callee = snippet(text(this.file, call.callee));
      return {
        kind: 'invalid',
        problem: problem(
          'test-without-body',
          call,
          `${callee}() has no test body, so Playwright fails to load the file and runs no tests at all.`,
        ),
      };
    }
    const state = STATES.get(key) ?? null;
    if (!declares && !isBodyless) return this.modifier(call, state as State, context);
    if (!hasDetails && !declarationOnly && (key === 'fail' || args.length === 3)) {
      return this.titleAsCondition(call, state as State, context);
    }
    const problems: Problem[] = [];
    if (isBodyless) {
      const callee = snippet(text(this.file, call.callee));
      const message = `${callee}() has no test body, so the test fails when it runs.`;
      problems.push({ ...problem('test-without-body', call, message), level: 'warning' });
    }
    const { title, problem: titleProblem } = readTitle(this.file, context.scopes, args[0], {
      stripTags: true,
      functionNames: false,
    });
    if (titleProblem) problems.push(titleProblem);
    const line = this.file.source.line(call.start);
    const fn = isFunctionNode(last) ? last : null;
    const callback = fn ?? namedFunction(this.file, context.scopes, last);
    this.checkFixtureArguments(callback);
    if (args.length === 3 && !hasDetails) {
      const callee = snippet(text(this.file, call.callee));
      const message = `${callee}(title, details, body) needs Playwright 1.42 or newer; before it, Playwright takes the details for the body, so the test fails when it runs, without their tags and annotations.`;
      problems.push({ ...problem('invalid-chain', call, message, callee), level: 'warning' });
    }
    return {
      kind: 'test',
      title,
      states: state ? [{ state, condition: null, reason: null, hasDynamicReason: false, line }] : [],
      isOnly: key.endsWith('only'),
      mode: null,
      details: this.details(args.length === 3 && hasDetails ? args[1] : undefined, context, problems, title.text),
      fn,
      hashed: callback ?? wrappedFunction(last),
      isParameterized: false,
      caseCount: null,
      cases: null,
      testContext: null,
      fixtures: destructuredNames(callback, 0),
      takesAllFixtures: takesWhole(callback, 0),
      usesBench: false,
      problems,
    };
  }

  /**
   * Playwright reads which fixtures a function takes from its source, and refuses a rest property among them, as
   * `({ page, ...fixtures })`, failing the whole run. A nested one, as `({ page: { mouse, ...rest } })`, is allowed.
   */
  private checkFixtureArguments(fn: FunctionNode | null): void {
    const parameter = fn?.params[0];
    const rest =
      parameter?.type === 'ObjectPattern' ? parameter.properties.find((item) => item.type === 'RestElement') : null;
    if (!rest || this.refusedRests.has(rest)) return;
    this.refusedRests.add(rest);
    const source = snippet(text(this.file, rest));
    const message = `Playwright refuses the rest property ${source} in fixture arguments, so it fails to load the file and runs no tests at all.`;
    this.problems.push(problem('invalid-fixture-argument', rest, message, source));
  }

  /** The fixture functions of `test.extend({ ... })`, each given as a function or as `[function, options]`. */
  private checkExtendFixtures(call: CallExpression, context: CallContext): void {
    const argument = call.arguments.at(0);
    if (argument && argument.type !== 'SpreadElement') this.checkFixtureObject(argument, context.scopes, new Set());
  }

  /**
   * An object of fixtures, written in place or held in a constant, with the objects it spreads; `seen` ends a constant
   * that spreads itself, which throws at run time.
   */
  private checkFixtureObject(expression: Expression, scopes: readonly Node[], seen: Set<Node>): void {
    const node = unwrap(expression);
    if (seen.has(node)) return;
    seen.add(node);
    if (node.type === 'Identifier') {
      const constant = this.file.values.constantOf(node.name, scopes);
      if (constant) this.checkFixtureObject(constant.init, constant.scopes, seen);
      return;
    }
    if (node.type !== 'ObjectExpression') return;
    for (const property of node.properties) {
      if (property.type === 'SpreadElement') {
        this.checkFixtureObject(property.argument, scopes, seen);
        continue;
      }
      const value = unwrap(property.value);
      const fn = value.type === 'ArrayExpression' ? value.elements[0] : value;
      if (isFunctionNode(fn)) this.checkFixtureArguments(fn);
      else if (fn?.type === 'Identifier') this.checkFixtureArguments(this.file.values.functionOf(fn.name, scopes));
    }
  }

  /** `test.step(title, body)` in a test body; a title that can't be worked out is kept as source text. */
  private step(call: CallExpression, isSkipped: boolean, context: CallContext): ApiCall {
    const { title } = readTitle(this.file, context.scopes, call.arguments[0], {
      stripTags: false,
      functionNames: false,
    });
    return { kind: 'step', title, isSkipped, fn: findFunction(call.arguments, 1) };
  }

  private modifier(call: CallExpression, state: State, context: CallContext): ApiCall {
    const [condition, description] = [call.arguments.at(0), call.arguments.at(1)];
    if (isFunctionNode(condition)) this.checkFixtureArguments(condition);
    if (call.arguments.length === 1 && condition?.type !== 'SpreadElement' && atLeast(this.file.version, 1, 65)) {
      const resolved = this.file.values.resolve(condition as Expression, context.scopes);
      if (isTitleLiteral(condition) || (resolved.ok && typeof resolved.value === 'string')) {
        return this.describedModifier(condition as Expression, state, context);
      }
    }
    const problems: Problem[] = [];
    if (isTitleLiteral(condition)) {
      const callee = snippet(text(this.file, call.callee));
      problems.push(
        problem(
          'skip-without-body',
          call,
          `${callee}(${snippet(text(this.file, condition))}) has no test body, so Playwright treats the title as a condition and applies it to every test in the scope.`,
          snippet(text(this.file, call)),
        ),
      );
    }
    const reason = readReason(this.file, context.scopes, description);
    if (reason.problem) problems.push(reason.problem);
    return {
      kind: 'modifier',
      state,
      condition: readCondition(this.file, context.scopes, condition),
      reason: reason.reason,
      hasDynamicReason: reason.isDynamic,
      problems,
    };
  }

  /**
   * Before Playwright 1.42, `test.fail(title, body)` and `test.skip()`, `fixme()` or `fail()` with details declare no
   * test: Playwright reads the title as the condition, and the rest as the reason.
   */
  private titleAsCondition(call: CallExpression, state: State, context: CallContext): ApiCall {
    const callee = snippet(text(this.file, call.callee));
    const form = call.arguments.length === 3 ? 'title, details, body' : 'title, body';
    const message = `${callee}(${form}) needs Playwright 1.42 or newer; before it, Playwright reads the title as a condition and applies ${callee}() to every test in the scope.`;
    return {
      kind: 'modifier',
      state,
      condition: readCondition(this.file, context.scopes, call.arguments[0]),
      reason: null,
      hasDynamicReason: false,
      problems: [problem('skip-without-body', call, message, snippet(text(this.file, call)))],
    };
  }

  /**
   * From Playwright 1.65, `test.skip(description)` with a string: the string is the reason, and still a condition, so
   * an empty one applies nothing. A template literal with text of its own is never empty.
   */
  private describedModifier(node: Expression, state: State, context: CallContext): ApiCall {
    const hasText = node.type === 'TemplateLiteral' && node.quasis.some((quasi) => quasi.value.cooked !== '');
    const condition: Condition = hasText
      ? { applies: 'always', text: null }
      : readCondition(this.file, context.scopes, node);
    const reason =
      condition.applies === 'never'
        ? { reason: null, isDynamic: false, problem: null }
        : readReason(this.file, context.scopes, node);
    return {
      kind: 'modifier',
      state,
      condition,
      reason: reason.reason,
      hasDynamicReason: reason.isDynamic,
      problems: reason.problem ? [reason.problem] : [],
    };
  }

  private describeCall(
    call: CallExpression,
    kind: { only?: boolean; state?: State; mode?: Mode },
    context: CallContext,
  ): ApiCall {
    const args = call.arguments;
    if (args.length === 0) return { kind: 'other' };
    const anonymous =
      isFunctionNode(args[0]) || (args.length === 1 && namedFunction(this.file, context.scopes, args[0]) !== null);
    const problems: Problem[] = [];
    let title = null;
    if (!anonymous) {
      const read = readTitle(this.file, context.scopes, args[0], { stripTags: true, functionNames: false });
      title = read.title;
      if (read.problem) problems.push(read.problem);
    }
    const fn = anonymous ? (isFunctionNode(args[0]) ? args[0] : null) : findFunction(args, 1);
    const callback = fn ?? namedFunction(this.file, context.scopes, args.at(-1));
    if (callback?.async && containsAwait(callback)) {
      problems.push(
        problem(
          'async-describe',
          callback,
          'The describe callback awaits, but Playwright does not wait for it; tests declared after the first await end up in the describe around it, or are not collected.',
        ),
      );
    }
    const line = this.file.source.line(call.start);
    return {
      kind: 'describe',
      title,
      states: kind.state ? [{ state: kind.state, condition: null, reason: null, hasDynamicReason: false, line }] : [],
      isOnly: kind.only === true,
      mode: kind.mode ?? null,
      isShuffled: false,
      passesDown: null,
      // Before Playwright 1.42 a describe has no tags: the report gives a test only those of its own title.
      details: atLeast(this.file.version, ...DETAILS_ADDED_IN)
        ? this.details(!anonymous && args.length === 3 ? args[1] : undefined, context, problems, title?.text ?? '')
        : this.details(undefined, context, problems, ''),
      fn,
      hashed: callback ?? wrappedFunction(args.at(-1)),
      isParameterized: false,
      caseCount: null,
      cases: null,
      problems,
    };
  }

  private configure(call: CallExpression, context: CallContext): ApiCall {
    const options = call.arguments[0] ? readOptions(this.file, context.scopes, call.arguments[0]) : null;
    const option = options?.values.get('mode');
    const mode =
      option?.resolved.ok && ['parallel', 'serial', 'default'].includes(option.resolved.value as string)
        ? (option.resolved.value as Mode)
        : null;
    const problems = mode
      ? []
      : [
          ...(options ? unresolvedOptions(this.file, options, 'the mode is unknown') : []),
          ...(option && !option.resolved.ok
            ? [unresolvedOption(this.file, 'mode', option.node, option.resolved.importedFrom, 'the mode is unknown')]
            : []),
        ];
    const locks: string[] = [];
    const lock = options?.values.get('lock');
    if (lock && atLeast(this.file.version, 1, 64)) {
      const strings = readStrings(this.file, context.scopes, lock);
      locks.push(...strings.values);
      for (const { node: unresolved, importedFrom } of strings.unresolved) {
        problems.push(unresolvedOption(this.file, 'lock', unresolved, importedFrom, 'the lock is missing'));
      }
    }
    const run: RunSettings = {};
    const timeout = options?.values.get('timeout');
    const timeoutValue = timeout ? readCount(this.file, 'timeout', timeout, problems) : null;
    if (timeoutValue !== null) run.timeout = timeoutValue;
    const retries = options?.values.get('retries');
    if (retries) this.configureRetries(retries, run, context, problems);
    if (!mode && locks.length === 0 && Object.keys(run).length === 0) {
      return problems.length > 0 ? { kind: 'invalid', problem: problems[0] } : { kind: 'other' };
    }
    return { kind: 'configure', mode, locks, run, problems };
  }

  /** `retries` as a number, or since Playwright 1.66 as a list of `{ count, condition? }` rules. */
  private configureRetries(option: OptionValue, run: RunSettings, context: CallContext, problems: Problem[]): void {
    const node = unwrap(option.node);
    if (node.type !== 'ArrayExpression') {
      const count = readCount(this.file, 'retries', option, problems);
      if (count !== null) run.retry = { count, delay: null, condition: null };
      return;
    }
    if (!atLeast(this.file.version, 1, 66)) {
      const source = snippet(text(this.file, node));
      const message = `Option retries: ${source} is a list, which Playwright reads from 1.66; before, it is not applied.`;
      problems.push(problem('unresolved-option', node, message, source));
      return;
    }
    let max = 0;
    const conditions: string[] = [];
    for (const element of node.elements) {
      if (element === null || element.type === 'SpreadElement') {
        const target = element ?? node;
        const source = snippet(text(this.file, target));
        problems.push(
          problem(
            'unresolved-option',
            target,
            `Option retries: ${source} could not be worked out; the retries are not applied.`,
            source,
          ),
        );
        return;
      }
      const entry = readOptions(this.file, context.scopes, element);
      if (entry.unresolved.length > 0) {
        problems.push(...unresolvedOptions(this.file, entry, 'the retries are not applied'));
        return;
      }
      const countOption = entry.values.get('count');
      const count = countOption ? readCount(this.file, 'retries.count', countOption, problems) : null;
      if (count === null) {
        if (!countOption) {
          const source = snippet(text(this.file, element));
          problems.push(
            problem(
              'unresolved-option',
              element,
              `Option retries: ${source} has no count; the retries are not applied.`,
              source,
            ),
          );
        }
        return;
      }
      if (count > max) max = count;
      const condition = entry.values.get('condition');
      if (condition) conditions.push(snippet(text(this.file, condition.node)));
    }
    run.retry = { count: max, delay: null, condition: conditions.length > 0 ? conditions.join(', ') : null };
  }

  /** `test.setTimeout(ms)` or `test.slow(condition?, description?)`, which apply where they are called. */
  private runSetting(call: CallExpression, key: string, context: CallContext): ApiCall {
    const problems: Problem[] = [];
    const settings: RunSettings = {};
    const first = call.arguments.at(0);
    if (key === 'slow') {
      const condition = readCondition(this.file, context.scopes, first);
      if (condition.applies !== 'never')
        settings.slow = { conditions: condition.text === null ? null : [condition.text] };
    } else if (first && first.type !== 'SpreadElement') {
      const option = { node: first, resolved: this.file.values.resolve(first, context.scopes) };
      const timeout = readCount(this.file, 'timeout', option, problems);
      if (timeout !== null) settings.timeout = timeout;
    }
    return { kind: 'run', settings, argument: first ? snippet(text(this.file, first)) : null, problems };
  }

  /** `test.info().annotations.push(...)` inside a test body. */
  private annotationsPush(call: CallExpression, links: Link[], context: CallContext): ApiCall {
    const isPush =
      links.length === 3 && links[0].args !== null && links[1].name === 'annotations' && links[2].name === 'push';
    if (!isPush || !context.inTest) return { kind: 'other' };
    const problems: Problem[] = [];
    const items = call.arguments.flatMap((arg) =>
      arg.type === 'SpreadElement' ? [] : this.annotations(this.option(arg, context.scopes), context.scopes, problems),
    );
    return { kind: 'annotations', items, problems };
  }

  private option(node: Expression, scopes: readonly Node[]): OptionValue {
    return { node, resolved: this.file.values.resolve(node, scopes) };
  }

  /** Reads the `{ tag, annotation, lock }` details of a test or describe. */
  private details(node: Argument | undefined, context: CallContext, problems: Problem[], title: string): Details {
    const details: Details = { tags: titleTags(title), annotations: [], locks: [], meta: null, run: {} };
    if (!node) return details;
    const options = readOptions(this.file, context.scopes, node);
    problems.push(...unresolvedOptions(this.file, options, 'its tags, annotations and locks are missing'));
    const tag = options.values.get('tag');
    if (tag) {
      const tags = readStrings(this.file, context.scopes, tag);
      for (const value of tags.values) {
        if (value.startsWith('@')) {
          details.tags.push(value);
        } else {
          problems.push(
            problem(
              'tag-without-at',
              tag.node,
              `Tag "${value}" does not start with "@", so Playwright fails to load the file and runs no tests at all.`,
              value,
            ),
          );
        }
      }
      for (const { node: unresolved, importedFrom } of tags.unresolved) {
        const source = snippet(text(this.file, unresolved));
        problems.push(
          problem(
            'unresolved-tag',
            unresolved,
            `Tag value ${source}${origin(importedFrom)} could not be worked out; the tag is missing.`,
            source,
          ),
        );
      }
    }
    const annotation = options.values.get('annotation');
    if (annotation) details.annotations.push(...this.annotations(annotation, context.scopes, problems));
    const lock = options.values.get('lock');
    if (lock && atLeast(this.file.version, 1, 63)) {
      const locks = readStrings(this.file, context.scopes, lock);
      details.locks.push(...locks.values);
      for (const { node: unresolved, importedFrom } of locks.unresolved) {
        problems.push(unresolvedOption(this.file, 'lock', unresolved, importedFrom, 'the lock is missing'));
      }
    }
    return details;
  }

  private annotations(option: OptionValue, scopes: readonly Node[], problems: Problem[]): Annotation[] {
    const node = unwrap(option.node);
    if (node.type === 'ArrayExpression') {
      return node.elements.flatMap((element) =>
        element === null || element.type === 'SpreadElement'
          ? []
          : this.annotations(this.option(element, scopes), scopes, problems),
      );
    }
    const { resolved } = option;
    const values = resolved.ok ? (Array.isArray(resolved.value) ? resolved.value : [resolved.value]) : [null];
    const lineStart = this.file.source.line(node.start);
    const annotations: Annotation[] = [];
    for (const value of values) {
      const object = typeof value === 'object' && value !== null && !Array.isArray(value) ? value : null;
      const description = object?.description;
      if (typeof object?.type === 'string' && (description === undefined || typeof description === 'string')) {
        annotations.push({ type: object.type, description: description ?? null, lineStart });
      } else {
        const source = snippet(text(this.file, node));
        const from = resolved.ok ? null : resolved.importedFrom;
        problems.push(
          problem(
            'unresolved-annotation',
            node,
            `Annotation ${source}${origin(from)} could not be worked out; it is missing.`,
            source,
          ),
        );
      }
    }
    return annotations;
  }
}

function titleTags(title: string): string[] {
  return title.match(/@\S+/g) ?? [];
}

function containsAwait(fn: FunctionNode): boolean {
  const visit = (node: Node): boolean => {
    if (node.type === 'AwaitExpression' || (node.type === 'ForOfStatement' && node.await)) return true;
    if (node !== fn && (node.type === 'FunctionDeclaration' || isFunctionNode(node))) return false;
    return childNodes(node).some(visit);
  };
  return visit(fn);
}
