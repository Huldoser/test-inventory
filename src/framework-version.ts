import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Node } from 'oxc-parser';
import { childNodes } from './ast.ts';
import { parseFile } from './parse.ts';
import { globSync } from 'tinyglobby';
import { nodeTestCommands } from './node-scripts.ts';
import { majorMinor, OptionsError } from './options.ts';
import type { Framework } from './types.ts';

/** The package of each runner; `node:test` ships with Node.js. */
const PACKAGES: Record<Exclude<Framework, 'node' | 'bun'>, string> = {
  playwright: '@playwright/test',
  vitest: 'vitest',
  jest: 'jest',
  mocha: 'mocha',
  // Karma and Angular projects list only jasmine-core, which the jasmine command depends on.
  jasmine: 'jasmine-core',
  cypress: 'cypress',
  webdriverio: '@wdio/cli',
};

/** The packages that give a framework's version, the first found. */
function versionPackages(framework: Exclude<Framework, 'node' | 'bun'>): string[] {
  return framework === 'jasmine' ? [PACKAGES.jasmine, 'jasmine'] : [PACKAGES[framework]];
}

/**
 * The packages that show a project runs a framework. For Jasmine, the jasmine command or Karma's adapter: jasmine-core
 * alone is often left over in projects that moved to Jest, or comes with type packages.
 */
function runnerPackages(framework: Exclude<Framework, 'node' | 'bun'>): string[] {
  switch (framework) {
    case 'jasmine':
      return ['jasmine', 'karma-jasmine'];
    case 'vitest':
      return ['vitest', '@effect/vitest'];
    case 'jest':
      return ['jest', '@jest/globals', '@fast-check/jest'];
    default:
      return [PACKAGES[framework]];
  }
}

/** Each framework's name in messages. */
export const FRAMEWORK_NAMES: Record<Framework, string> = {
  playwright: 'Playwright',
  vitest: 'Vitest',
  jest: 'Jest',
  mocha: 'Mocha',
  jasmine: 'Jasmine',
  cypress: 'Cypress',
  webdriverio: 'WebdriverIO',
  node: 'node:test',
  bun: 'Bun',
};

/** Oldest supported version of each framework, as major, minor and for Bun, whose 1.2.23 changed how it runs tests, patch. */
export const OLDEST: Record<Framework, number[]> = {
  playwright: [1, 31],
  vitest: [1, 0],
  jest: [27, 0],
  mocha: [10, 0],
  jasmine: [3, 0],
  cypress: [10, 0],
  webdriverio: [7, 0],
  node: [22, 0],
  bun: [1, 2, 23],
};

/** Where the framework version came from. */
export interface DetectedVersion {
  version: string;
  /** The file it was read from, relative to the root. */
  source: string;
  /** Only a range is known, such as `^4.0.0`; `version` is its lowest version. */
  range: string | null;
}

/** A file's text, or null when it is missing or can't be read. */
function readText(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readJson(file: string): unknown {
  const text = readText(file);
  try {
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** The root, then each folder above it, as a monorepo package's dependencies may be installed or locked higher up. */
export function folders(root: string): string[] {
  const list: string[] = [];
  for (let folder = path.resolve(root); ; folder = path.dirname(folder)) {
    list.push(folder);
    if (path.dirname(folder) === folder) return list;
  }
}

function installedVersion(folder: string, name: string): string | null {
  const manifest = readJson(path.join(folder, 'node_modules', name, 'package.json')) as { version?: unknown } | null;
  return typeof manifest?.version === 'string' ? manifest.version : null;
}

/** The version a lockfile in a folder records, and the lockfile's name. */
function lockedVersion(folder: string, name: string): { version: string; file: string } | null {
  const npm = readJson(path.join(folder, 'package-lock.json')) as {
    packages?: Record<string, { version?: string }>;
    dependencies?: Record<string, { version?: string }>;
  } | null;
  const recorded = npm?.packages?.[`node_modules/${name}`]?.version ?? npm?.dependencies?.[name]?.version ?? null;
  // npm 5 records the tarball of some packages in place of their version, and a git dependency's source.
  const tarball = new RegExp(`/-/${escape(path.posix.basename(name))}-(\\d+\\.\\d+\\.\\d+[^/]*)\\.tgz$`);
  const fromNpm = majorMinor(recorded) ? recorded : (tarball.exec(recorded ?? '')?.[1] ?? null);
  if (fromNpm) return { version: fromNpm, file: 'package-lock.json' };
  const pnpm = readText(path.join(folder, 'pnpm-lock.yaml'));
  // A key ends at the version: `vitest@5.0.0>happy-dom` in `overrides` selects a package below the runner.
  const fromPnpm = pnpm && new RegExp(`^\\s+'?/?${escape(name)}@(\\d+\\.\\d+\\.\\d+[^:'(\\s>]*)['(:]`, 'm').exec(pnpm);
  if (fromPnpm) return { version: fromPnpm[1], file: 'pnpm-lock.yaml' };
  const yarn = readText(path.join(folder, 'yarn.lock'));
  const fromYarn =
    yarn &&
    new RegExp(`^"?${escape(name)}@[^\\r\\n]*:\\r?\\n\\s+version:? "?(\\d+\\.\\d+\\.\\d+[^"\\s]*)`, 'm').exec(yarn);
  if (fromYarn) return { version: fromYarn[1], file: 'yarn.lock' };
  const bun = readText(path.join(folder, 'bun.lock'));
  const fromBun = bun && new RegExp(`"${escape(name)}": \\["${escape(name)}@(\\d+\\.\\d+\\.\\d+[^"]*)"`).exec(bun);
  return fromBun ? { version: fromBun[1], file: 'bun.lock' } : null;
}

/** The version a package.json in a folder declares: exact, or the lowest version of a range. */
function declaredVersion(folder: string, name: string): { version: string; range: string | null } | null {
  const manifest = readJson(path.join(folder, 'package.json')) as Record<
    string,
    Record<string, unknown> | undefined
  > | null;
  for (const field of ['devDependencies', 'dependencies', 'peerDependencies']) {
    const declared = manifest?.[field]?.[name];
    const lowest = typeof declared === 'string' ? /\d+\.\d+(\.\d+)?(-[0-9A-Za-z.-]+)?/.exec(declared) : null;
    if (typeof declared === 'string' && lowest) {
      const exact = /^=?v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(declared.trim());
      return { version: lowest[0], range: exact ? null : declared };
    }
  }
  return null;
}

/**
 * The framework version from the installed package, then a lockfile, then package.json, each looked for in the root
 * and the folders above it. A version range, as in `^4.0.0`, is used only when nothing else is found. When none of
 * those has the framework, as in a monorepo whose root leaves it to a package such as `code/`, the shallowest package
 * below the root that declares it and holds one of the scanned `files` is read the same way, from its own folder up.
 */
export function detectFrameworkVersion(
  root: string,
  framework: Framework,
  files: readonly string[],
): DetectedVersion | null {
  if (framework === 'node') return nodeVersion(root);
  if (framework === 'bun') return bunVersion(root);
  for (const name of versionPackages(framework)) {
    const found = detectIn(root, folders(root), name);
    if (found) return found;
  }
  const name = PACKAGES[framework];
  // In path order, then shallowest first; the sort is stable, so packages as deep stay in path order.
  const nested = globSync('**/package.json', { cwd: root, ignore: ['**/node_modules/**'] })
    .sort()
    .sort((a, b) => a.split('/').length - b.split('/').length)
    .map((file) => path.dirname(file))
    .find(
      (folder) =>
        files.some((file) => file.startsWith(`${folder}/`)) && declaredVersion(path.join(root, folder), name) !== null,
    );
  return nested === undefined ? null : detectIn(root, folders(path.join(root, nested)), name);
}

function detectIn(root: string, all: string[], name: string): DetectedVersion | null {
  const source = (folder: string, file: string) => path.relative(root, path.join(folder, file)).replaceAll('\\', '/');
  for (const folder of all) {
    const version = installedVersion(folder, name);
    if (version) return { version, source: source(folder, `node_modules/${name}/package.json`), range: null };
  }
  for (const folder of all) {
    const locked = lockedVersion(folder, name);
    if (locked) return { version: locked.version, source: source(folder, locked.file), range: null };
  }
  for (const folder of all) {
    const declared = declaredVersion(folder, name);
    if (declared) return { ...declared, source: source(folder, 'package.json') };
  }
  return null;
}

/**
 * The Node.js version a project pins, whose `node:test` runs its tests: the first of `.node-version`, `.nvmrc`, Volta's
 * `node` and the newest version `engines.node` names, in the root, then in each folder above it. A pin without a
 * minor, as `24`, or an alias, as `lts/*`, is a range or nothing.
 */
function nodeVersion(root: string): DetectedVersion | null {
  const source = (folder: string, file: string) => path.relative(root, path.join(folder, file)).replaceAll('\\', '/');
  for (const folder of folders(root)) {
    for (const file of ['.node-version', '.nvmrc']) {
      const pinned = readText(path.join(folder, file))?.trim() ?? '';
      const found = /^v?(\d+)(?:\.(\d+)(?:\.(\d+))?)?$/.exec(pinned);
      if (!found) continue;
      const [major, minor, patch] = [found[1], found[2] as string | undefined, found[3] as string | undefined];
      return {
        version: `${major}.${minor ?? 0}.${patch ?? 0}`,
        source: source(folder, file),
        range: minor === undefined ? pinned : null,
      };
    }
    const manifest = readJson(path.join(folder, 'package.json')) as {
      volta?: { node?: unknown };
      engines?: { node?: unknown };
    } | null;
    const volta = manifest?.volta?.node;
    if (typeof volta === 'string' && /^\d+\.\d+\.\d+$/.test(volta)) {
      return { version: volta, source: source(folder, 'package.json'), range: null };
    }
    // `engines.node` is a floor: the newest version it names is the likeliest to run, and none older than node:test's.
    const engines = manifest?.engines?.node;
    const named = typeof engines === 'string' ? [...engines.matchAll(/\d+(?:\.\d+){0,2}/g)].map(versionParts) : [];
    if (typeof engines === 'string' && named.length > 0) {
      const newest = named.reduce((a, b) => (compareParts(b, a) > 0 ? b : a));
      const floor = compareParts(newest, [...OLDEST.node, 0]) < 0 ? [...OLDEST.node, 0] : newest;
      return { version: floor.join('.'), source: source(folder, 'package.json'), range: engines };
    }
  }
  return null;
}

function versionParts(match: RegExpExecArray | RegExpMatchArray): number[] {
  const [major, minor = 0, patch = 0] = match[0].split('.').map(Number);
  return [major, minor, patch];
}

function compareParts(a: number[], b: number[]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/**
 * The Bun version a project pins: `.bun-version`, which setup-bun reads, or `packageManager` or `engines.bun` in
 * package.json, in the root, then in each folder above it; else the version of `@types/bun` or `bun-types`, which Bun
 * publishes with each release, read as other packages are.
 */
function bunVersion(root: string): DetectedVersion | null {
  const source = (folder: string, file: string) => path.relative(root, path.join(folder, file)).replaceAll('\\', '/');
  for (const folder of folders(root)) {
    const pinned = readText(path.join(folder, '.bun-version'))?.trim() ?? '';
    if (/^v?\d+\.\d+\.\d+$/.test(pinned)) {
      return { version: pinned.replace(/^v/, ''), source: source(folder, '.bun-version'), range: null };
    }
    const manifest = readJson(path.join(folder, 'package.json')) as {
      packageManager?: unknown;
      engines?: { bun?: unknown };
    } | null;
    const manager =
      typeof manifest?.packageManager === 'string' ? /^bun@(\d+\.\d+\.\d+)/.exec(manifest.packageManager) : null;
    if (manager) return { version: manager[1], source: source(folder, 'package.json'), range: null };
    const engines = manifest?.engines?.bun;
    const lowest = typeof engines === 'string' ? /\d+\.\d+(\.\d+)?/.exec(engines) : null;
    if (typeof engines === 'string' && lowest) {
      const [major, minor, patch = '0'] = lowest[0].split('.');
      return { version: `${major}.${minor}.${patch}`, source: source(folder, 'package.json'), range: engines };
    }
  }
  for (const name of ['@types/bun', 'bun-types']) {
    const found = detectIn(root, folders(root), name);
    if (found) return found;
  }
  return null;
}

/** Config file names of each runner. A Vite config alone doesn't count, as Vite apps without Vitest have one. */
const TEST_FILE_SUFFIX = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const jsConfigOf = (runner: string, kind = 'config') =>
  new RegExp(`^${runner}(?:[.-]\\w+)*[.-]${kind}(?:\\.[\\w-]+)?\\.[cm]?[jt]s$`);
const CONFIG_NAMES: Record<Framework, RegExp> = {
  playwright: jsConfigOf('playwright'),
  vitest: /^(?:vitest(?:[.-]\w+)*[.-]config(?:\.[\w-]+)?\.[cm]?[jt]s|vitest\.workspace\.(?:[cm]?[jt]s|json))$/,
  jest: /^jest(?:[.-]\w+)*[.-]config(?:\.[\w-]+)?\.(?:[cm]?[jt]s|json)$/,
  mocha: /^\.mocharc\.([cm]?js|ya?ml|jsonc?)$/,
  // Matched against the path, not only the name: Jasmine's config is in spec/support or a standalone jasmine.json.
  jasmine: /(^|\/)(?:spec\/support\/jasmine\.(?:m?js|json)|jasmine\.json)$/,
  cypress: /^(?:cypress(?:[.-]\w+)*[.-]config(?:\.[\w-]+)?\.[cm]?[jt]s|cypress\.json)$/,
  webdriverio: jsConfigOf('wdio', 'conf'),
  node: /^node\.config\.json$/,
  bun: /^bunfig\.toml$/,
};

/**
 * Whether a file is a runner's config. A `bunfig.toml` counts only with a `[test]` table, as projects that run another
 * runner keep one for Bun's installs. Test files named after a config (such as `vitest.config.test.ts`) never count.
 */
function isConfig(root: string, file: string, framework: Framework): boolean {
  const base = path.basename(file);
  if (TEST_FILE_SUFFIX.test(base)) return false;
  if (!CONFIG_NAMES[framework].test(framework === 'jasmine' ? file : base)) return false;
  // A file that can't be read gives null, which holds no table.
  return framework !== 'bun' || /^\s*\[test\]/m.test(String(readText(path.join(root, file))));
}

/**
 * Whether a package.json lists a runner, or for Jest or Mocha has a `jest` or `mocha` key, its config, or for
 * `node:test` has a script that runs `node --test`.
 */
export function declares(manifest: string, framework: Framework): boolean {
  const json = readJson(manifest) as Record<string, Record<string, unknown> | undefined> | null;
  const fields = ['devDependencies', 'dependencies', 'peerDependencies', 'optionalDependencies'];
  if (framework === 'bun') {
    return Object.values(json?.scripts ?? {}).some(
      (script) => typeof script === 'string' && /(^|[\s;&|(])bun\s+test(?=\s|$)/.test(script),
    );
  }
  if (framework === 'node') {
    return Object.values(json?.scripts ?? {}).some(
      (script) => typeof script === 'string' && nodeTestCommands(script).length > 0,
    );
  }
  return (
    fields.some((field) => runnerPackages(framework).some((name) => json?.[field]?.[name] !== undefined)) ||
    ((framework === 'jest' || framework === 'mocha') && json?.[framework] !== undefined)
  );
}

const SOURCE_EXTENSION = '{js,ts,jsx,tsx,mjs,mts,cjs,cts}';
const BUILTIN_FILES = ['**/test/**/*', '**/test', '**/test-*', '**/*{.test,.spec,-test,_test,_spec}'].map(
  (name) => `${name}.${SOURCE_EXTENSION}`,
);
const IGNORE_IMPORTS =
  /(?:^|\/)(?:vendor|dist|build|out|coverage|\.next|\.nuxt|\.svelte-kit|\.turbo|fixtures|__fixtures__|examples|templates|__mocks__|benchmarks)\//;

/** Only parse plausible test sources that actually mention a built-in test module. */
function importedRunners(root: string, files: string[], found: Framework[]): void {
  const record = (value: unknown) => {
    if (value === 'node:test' || value === 'bun:test') {
      const runner = value === 'node:test' ? 'node' : 'bun';
      if (!found.includes(runner)) found.push(runner);
    }
  };
  function visit(node: Node): void {
    if (
      node.type === 'ImportDeclaration' &&
      node.importKind !== 'type' &&
      (!node.specifiers.length || node.specifiers.some((s) => s.type !== 'ImportSpecifier' || s.importKind !== 'type'))
    )
      record(node.source.value);
    if (
      node.type === 'CallExpression' &&
      node.callee.type === 'Identifier' &&
      node.callee.name === 'require' &&
      node.arguments[0]?.type === 'Literal'
    )
      record(node.arguments[0].value);
    for (const child of childNodes(node)) visit(child);
  }
  for (const file of files) {
    if (found.includes('node') && found.includes('bun')) break;
    if (
      IGNORE_IMPORTS.test(file) ||
      !/(?:^|\/)test\/|(?:^|\/)test(?:-.*)?\.[cm]?[jt]sx?$|[._-](?:test|spec)\.[cm]?[jt]sx?$/.test(file)
    )
      continue;
    const code = readText(path.join(root, file));
    if (!code || !/(node|bun):test/.test(code)) continue;
    const parsed = parseFile(file, code);
    if (!parsed.error) visit(parsed.program);
  }
}

/**
 * All runners a project uses: those whose package a package.json in the root or a folder below it, outside `ignore`,
 * lists, or whose config is there, plus Node and Bun test imports. Without a manifest or config below, a
 * monorepo may declare its runner once at its top.
 */
export function detectFrameworks(root: string, ignore: readonly string[], declaredOnly = false): Framework[] {
  const below = globSync(
    [
      '**/package.json',
      '**/*.config.*',
      '**/*-config.*',
      '**/*.conf.*',
      '**/*-conf.*',
      '**/vitest.workspace.*',
      '**/.mocharc.*',
      '**/spec/support/jasmine.*',
      '**/jasmine.json',
      '**/cypress.json',
      '**/node.config.json',
      '**/bunfig.toml',
      ...(declaredOnly ? [] : BUILTIN_FILES),
    ],
    {
      cwd: root,
      followSymbolicLinks: false,
      ignore: ['**/node_modules/**', '**/.git/**', ...ignore],
    },
  );
  const manifests = below.filter((file) => path.basename(file) === 'package.json').map((file) => path.join(root, file));
  const above = folders(root)
    .slice(1)
    .map((folder) => path.join(folder, 'package.json'));
  const all = ['playwright', 'vitest', 'jest', 'mocha', 'jasmine', 'cypress', 'webdriverio', 'node', 'bun'] as const;
  const found: Framework[] = all.filter(
    (framework) =>
      below.some((file) => isConfig(root, file, framework)) ||
      manifests.some((manifest) => declares(manifest, framework)),
  );
  if (!found.length) found.push(...all.filter((framework) => above.some((manifest) => declares(manifest, framework))));
  if (!declaredOnly) importedRunners(root, below, found);
  return all.filter((framework) => found.includes(framework));
}

/**
 * The runner a project uses, for a scan without `framework`. Throws an `OptionsError` when the project uses none of
 * them or several, naming what it found.
 */
export function detectFramework(root: string, ignore: readonly string[]): Framework {
  const found = detectFrameworks(root, ignore);
  if (found.length === 1) return found[0];
  if (found.length === 0) {
    throw new OptionsError(
      'options.framework is needed: no package.json in the root, below it or above it lists @playwright/test, vitest, jest, mocha, jasmine, cypress or @wdio/cli or has a script that runs node --test or bun test, and no config of theirs is in the root or below.',
    );
  }
  const names = found.map((framework) => FRAMEWORK_NAMES[framework]);
  const values = found.map((framework) => `"${framework}"`);
  throw new OptionsError(
    `options.framework is needed, as the project uses ${names.slice(0, -1).join(', ')} and ${names.at(-1) as string}: scan them together with --all or scanWorkspace(), check them with test-inventory audit, or scan once with each of ${values.join(', ')}.`,
  );
}
