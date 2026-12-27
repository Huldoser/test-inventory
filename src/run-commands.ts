import { existsSync } from 'node:fs';
import path from 'node:path';
import { checkObject, invalid, OptionsError } from './options.ts';
import type { Framework, Inventory, WorkspaceInventory } from './types.ts';

/** Package manager whose runner launcher (`npx`, `pnpm exec`, `yarn` or `bunx`) `runCommands()` formats, or `'auto'` to detect from lockfiles. */
export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun' | 'auto';

type ResolvedPackageManager = Exclude<PackageManager, 'auto'>;

/** Options for formatting runner commands. */
export interface RunCommandsOptions {
  /** Package manager launcher for installed runner binaries (`'auto'` detects from lockfiles; default: `'npm'`, using `npx`). */
  packageManager?: PackageManager;
  /** Directory from which `packageManager: 'auto'` searches upward for lockfiles (default: `process.cwd()`). */
  root?: string;
}

/** A command line that runs some test files of an inventory with their runner, config and projects. */
export interface RunCommand {
  /** The config the files run with, from the project root; null when the scan found none. */
  config: string | null;
  /** The projects of the config that run the files, as the command selects them; `[]` to run every project. */
  projects: string[];
  /** The test files, sorted. */
  files: string[];
  /** The command line, to run from the project root in a POSIX shell. */
  command: string;
  /** What the command runs beyond `files` or why it can't run them as it is; null otherwise. */
  caveat: string | null;
}

const PACKAGE_MANAGERS: readonly PackageManager[] = ['npm', 'pnpm', 'yarn', 'bun', 'auto'];

function detectPackageManager(root: string): ResolvedPackageManager {
  for (let current = root; ; current = path.dirname(current)) {
    if (existsSync(path.join(current, 'pnpm-lock.yaml'))) return 'pnpm';
    if (existsSync(path.join(current, 'yarn.lock'))) return 'yarn';
    if (existsSync(path.join(current, 'bun.lock')) || existsSync(path.join(current, 'bun.lockb'))) return 'bun';
    if (existsSync(path.join(current, 'package-lock.json'))) return 'npm';
    if (path.dirname(current) === current) return 'npm';
  }
}

function launcherFor(packageManager: ResolvedPackageManager): string[] {
  switch (packageManager) {
    case 'pnpm':
      return ['pnpm', 'exec'];
    case 'yarn':
      return ['yarn'];
    case 'bun':
      return ['bunx'];
    case 'npm':
      return ['npx'];
  }
}

/** Escapes characters Playwright treats as regular-expression syntax in positional test file filters. */
function escapePlaywrightRegex(file: string): string {
  return file.replace(/[\\[\]()+?*^${}|]/g, '\\$&');
}

/** An argument as a POSIX shell reads it back: quoted when it holds anything but plain path characters. */
function quote(argument: string): string {
  return /^[\w./@:+=,-]+$/.test(argument) ? argument : `'${argument.replaceAll("'", "'\\''")}'`;
}

/** What to know when a runner takes the paths in its config from the folder it starts in, and the config is below. */
function startCaveat(name: string, config: string | null, inside = ''): string | null {
  const folder = path.posix.dirname(config ?? '');
  const start = folder.endsWith(inside) ? path.posix.join('.', folder.slice(0, folder.length - inside.length)) : folder;
  if (start === '.') return null;
  return `${name} takes the paths in its config from the folder it starts in, so if the project starts it in ${start.replace(/\/$/, '')}, run it there, with paths from that folder.`;
}

/** The arguments of the command for one runner, and its caveat. */
function commandFor(
  framework: Framework,
  config: string | null,
  projects: string[],
  files: string[],
  packageManager: ResolvedPackageManager,
): { args: string[]; caveat: string | null } {
  const launcher = launcherFor(packageManager);
  const withConfig = (flag: string) => (config === null ? [] : [flag, config]);
  switch (framework) {
    case 'vitest':
      return {
        args: [
          ...launcher,
          'vitest',
          'run',
          ...files,
          ...withConfig('--config'),
          ...projects.flatMap((p) => ['--project', p]),
        ],
        caveat: null,
      };
    case 'jest': {
      const selected = projects.length > 0 ? ['--selectProjects', ...projects] : [];
      return {
        args: [...launcher, 'jest', ...withConfig('--config'), ...selected, '--runTestsByPath', ...files],
        caveat: null,
      };
    }
    case 'playwright': {
      // `--project` takes every name after it, so the files come first; Playwright treats positional filters as regexes.
      const selected = projects.length > 0 ? ['--project', ...projects] : [];
      return {
        args: [
          ...launcher,
          'playwright',
          'test',
          ...files.map(escapePlaywrightRegex),
          ...withConfig('--config'),
          ...selected,
        ],
        caveat: null,
      };
    }
    case 'mocha':
      return {
        args: [
          ...launcher,
          'mocha',
          ...withConfig(config?.endsWith('package.json') ? '--package' : '--config'),
          ...files,
        ],
        caveat:
          config === null
            ? null
            : 'Mocha adds the files to the spec of the config, so every spec the config lists runs too.',
      };
    case 'jasmine':
      return {
        args: [...launcher, 'jasmine', ...(config === null ? [] : [`--config=${config}`]), ...files],
        caveat: startCaveat('Jasmine', config, 'spec/support'),
      };
    case 'cypress':
      return {
        args: [
          ...launcher,
          'cypress',
          'run',
          ...withConfig('--config-file'),
          ...(projects.includes('component') ? ['--component'] : []),
          '--spec',
          files.join(','),
        ],
        caveat: startCaveat('Cypress', config),
      };
    case 'webdriverio':
      return {
        args: [
          ...launcher,
          'wdio',
          'run',
          ...(config === null ? [] : [config]),
          ...files.flatMap((file) => ['--spec', file]),
        ],
        caveat:
          config === null
            ? `No WebdriverIO config was found, and 'wdio run' needs one, as in '${[...launcher, 'wdio', 'run', 'wdio.conf.ts'].join(' ')}'.`
            : null,
      };
    case 'node':
      // node --test reads each argument as a glob; a character in brackets stands for itself.
      return { args: ['node', '--test', ...files.map((file) => file.replace(/[[\]*?{}]/g, '[$&]'))], caveat: null };
    case 'bun':
      // Without `./`, Bun takes an argument as part of a name to look for.
      return { args: ['bun', 'test', ...files.map((file) => `./${file}`)], caveat: null };
  }
}

export function resolvePackageManager(options: RunCommandsOptions | undefined): ResolvedPackageManager {
  if (options === undefined) return 'npm';
  const checked = checkObject(options, 'options');
  if (checked.root !== undefined && (typeof checked.root !== 'string' || checked.root === '')) {
    throw invalid('options.root', 'a non-empty string');
  }
  if (checked.packageManager === undefined || checked.packageManager === 'npm') return 'npm';
  if (checked.packageManager === 'auto') return detectPackageManager(path.resolve(checked.root ?? process.cwd()));
  if (checked.packageManager === 'pnpm' || checked.packageManager === 'yarn' || checked.packageManager === 'bun') {
    return checked.packageManager;
  }
  throw new OptionsError(
    `options.packageManager must be ${PACKAGE_MANAGERS.slice(0, -1)
      .map((item) => `"${item}"`)
      .join(', ')} or "auto"; got ${JSON.stringify(checked.packageManager)}.`,
  );
}

/**
 * The commands that run the tests an inventory (or multi-runner workspace inventory) keeps, as after
 * `filterInventory()` with `related`: one for each config, and for Cypress one for each testing type, with the projects
 * that run the tests, sorted by config. A test whose projects are unknown runs in every project of its config.
 */
export function runCommands(inventory: Inventory | WorkspaceInventory, options?: RunCommandsOptions): RunCommand[] {
  const packageManager = resolvePackageManager(options);
  if ('inventories' in inventory) {
    return inventory.inventories.flatMap((item) => runCommands(item, { packageManager }));
  }
  const configs = new Map(inventory.files.map((file) => [file.relativeFilePath, file.config]));
  const groups = new Map<string, { config: string | null; files: Set<string>; projects: Set<string>; all: boolean }>();
  for (const test of inventory.tests) {
    const config = configs.get(test.relativeFilePath) ?? null;
    // Cypress runs one testing type at a time.
    const type = inventory.framework === 'cypress' ? (test.projects?.join(',') ?? '') : '';
    const key = `${config ?? ''}\0${type}`;
    const group = groups.get(key) ?? { config, files: new Set(), projects: new Set(), all: false };
    groups.set(key, group);
    group.files.add(test.relativeFilePath);
    if (test.projects === null) group.all = true;
    // A config without projects has one with an empty name, which no flag selects.
    for (const name of test.projects ?? []) if (name !== '') group.projects.add(name);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, group]) => {
      const projects = group.all ? [] : [...group.projects].sort();
      const files = [...group.files].sort();
      const { args, caveat } = commandFor(inventory.framework, group.config, projects, files, packageManager);
      return { config: group.config, projects, files, command: args.map(quote).join(' '), caveat };
    });
}
