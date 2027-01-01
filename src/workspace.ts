import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { detectFrameworks } from './framework-version.ts';
import {
  checkComments,
  checkFlag,
  checkFrameworks,
  checkObject,
  checkSignal,
  checkStrings,
  invalid,
  type DiscoverRunnersOptions,
  type ScanOptions,
  type WorkspaceScanOptions,
} from './options.ts';
import { scan } from './scan.ts';
import { moduleResolver, sharedModuleResolvers } from './resolve.ts';
import { summarize } from './summary.ts';
import type { Framework, Inventory, Summary, WorkspaceInventory } from './types.ts';
import { toolVersion } from './version.ts';

function resolveRoot(value: unknown): string {
  if (value !== undefined && (typeof value !== 'string' || value === '')) {
    throw invalid('options.root', 'a non-empty string');
  }
  const root = path.resolve(value ?? process.cwd());
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw invalid('options.root', `a directory, and ${root} is not one`);
  }
  return root;
}

/** Combined summary across every inventory of a workspace scan. */
export function workspaceSummary(inventories: readonly Inventory[], fileCount: number): Summary {
  return summarize(
    fileCount,
    inventories.flatMap((inventory) => inventory.suites),
    inventories.flatMap((inventory) => inventory.tests),
    inventories.flatMap((inventory) => inventory.diagnostics),
  );
}

/**
 * Removes duplicate file entries and cross-runner noise (`framework-mismatch` / `file-not-run`) when another runner in
 * the workspace already owns the file with higher confidence:
 * - rank 3: runner collected the file with a config and extracted tests
 * - rank 2: runner extracted tests without a config and without `file-not-run` (for example `node:test` or Bun)
 * - rank 1: runner extracted tests but reported `file-not-run`
 * - rank 0: runner extracted no tests or reported `framework-mismatch`
 */
function reconcileWorkspace(inventories: Inventory[]): Inventory[] {
  const ranks = inventories.map((inventory) => {
    const about = (code: string) =>
      new Set(inventory.diagnostics.filter((diagnostic) => diagnostic.code === code).map((d) => d.relativeFilePath));
    const mismatched = about('framework-mismatch');
    const notRun = about('file-not-run');
    const map = new Map<string, number>();
    for (const file of inventory.files) {
      const rank =
        mismatched.has(file.relativeFilePath) || file.testCount === 0
          ? 0
          : notRun.has(file.relativeFilePath)
            ? 1
            : file.config === null
              ? 2
              : 3;
      map.set(file.relativeFilePath, rank);
    }
    return map;
  });

  const best = new Map<string, number>();
  const owner = new Map<string, number>();
  for (const [index, map] of ranks.entries()) {
    for (const [file, rank] of map) {
      if (rank > (best.get(file) ?? 0)) {
        best.set(file, rank);
        owner.set(file, index);
      }
    }
  }

  return inventories.map((inventory, index) => {
    const ownRanks = ranks[index];
    const dropped = new Set<string>();
    for (const [file, rank] of ownRanks) {
      const winner = best.get(file) ?? 0;
      if (winner > 0 && (rank < winner || owner.get(file) !== index)) dropped.add(file);
    }
    if (dropped.size === 0) return inventory;
    const files = inventory.files.filter((file) => !dropped.has(file.relativeFilePath));
    const usedConfigs = new Set(files.map((file) => file.config));
    const configs = inventory.configs.filter((config) => usedConfigs.has(config.relativeFilePath));
    const suites = inventory.suites.filter((suite) => !dropped.has(suite.relativeFilePath));
    const tests = inventory.tests.filter((test) => !dropped.has(test.relativeFilePath));
    const diagnostics = inventory.diagnostics.filter((diagnostic) => !dropped.has(diagnostic.relativeFilePath));
    const summary = summarize(files.length, suites, tests, diagnostics);
    return { ...inventory, summary, configs, files, suites, tests, diagnostics };
  });
}

/**
 * Discovers the test runners used under `root` from `package.json` manifests, runner configs and built-in test imports, in canonical order.
 * Returns `[]` when no supported runner is found.
 *
 * Throws a `TypeError` for invalid options.
 */
export function discoverRunners(options: DiscoverRunnersOptions = {}): Framework[] {
  const checked = checkObject(options, 'options');
  const ignore = checkStrings(checked.ignore, 'options.ignore', false);
  const root = resolveRoot(checked.root);
  return detectFrameworks(root, ignore, checkFlag(checked.declaredOnly, 'options.declaredOnly'));
}

/**
 * Scans every discovered test runner under `root` (or the explicitly specified `frameworks`) and returns a combined
 * workspace inventory. When multiple runners scan the same file, cross-runner duplicates and mismatch diagnostics are
 * dropped from non-owning runners so every test is counted cleanly.
 *
 * Throws a `TypeError` for invalid options. Problems with files and code are reported as diagnostics.
 */
export async function scanWorkspace(options: WorkspaceScanOptions = {}): Promise<WorkspaceInventory> {
  const checked = checkObject(options, 'options');
  const patterns =
    checked.patterns === undefined ? undefined : checkStrings(checked.patterns, 'options.patterns', true);
  const ignore = checkStrings(checked.ignore, 'options.ignore', false);
  const comments = checkComments(checked.comments, 'options.comments');
  const expandCases = checkFlag(checked.expandCases, 'options.expandCases');
  const testPackages = checkStrings(checked.testPackages, 'options.testPackages', false, 'package names');
  const assertionHelpers = checkStrings(
    checked.assertionHelpers,
    'options.assertionHelpers',
    false,
    'assertion helper names',
  );
  const signal = checkSignal(checked.signal, 'options.signal');
  signal?.throwIfAborted();
  const root = resolveRoot(checked.root);
  const frameworks =
    checked.frameworks === undefined
      ? detectFrameworks(root, ignore)
      : checkFrameworks(checked.frameworks, 'options.frameworks');

  const sharedReader = moduleResolver(root);
  const inventories: Inventory[] = [];
  for (const framework of frameworks) {
    signal?.throwIfAborted();
    const runnerOptions: ScanOptions = {
      root,
      framework,
      patterns,
      ignore,
      comments,
      expandCases,
      testPackages,
      assertionHelpers,
      signal: signal ?? undefined,
    };
    sharedModuleResolvers.set(runnerOptions, sharedReader);
    inventories.push(await scan(runnerOptions));
  }

  const reconciled = inventories.length > 1 ? reconcileWorkspace(inventories) : inventories;
  const uniqueFiles = new Set(reconciled.flatMap((inventory) => inventory.files.map((file) => file.relativeFilePath)));
  return {
    schemaVersion: 1,
    tool: { name: 'test-inventory', version: toolVersion },
    frameworks,
    summary: workspaceSummary(reconciled, uniqueFiles.size),
    inventories: reconciled,
  };
}
