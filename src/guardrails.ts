import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { Expression, Node } from 'oxc-parser';
import picomatch from 'picomatch';
import { childNodes, propertyName } from './ast.ts';
import { readConfigGates } from './config-gates.ts';
import { normalizePattern } from './files.ts';
import { toPosixPath } from './options.ts';
import { parseFile } from './parse.ts';
import { parseJsonc } from './resolve.ts';
import type { Diagnostic, Framework, GuardrailChange, GuardrailKind, Inventory, WorkspaceInventory } from './types.ts';
import { workflowTests, type WorkflowTests } from './workflow-configs.ts';

const CANDIDATE_TEST_FILE = /\.(?:test|spec|cy|e2e)\.[cm]?[jt]sx?$/i;
/** The other names a runner finds test files by. Elsewhere, a file like `test-utils.ts` is a helper. */
const OWN_CANDIDATES: Partial<Record<Framework, RegExp>> = {
  bun: /_(?:test|spec)\.[cm]?[jt]sx?$/i,
  node: /(?:^test-.+|.[-_]test)\.[cm]?[jt]s$/,
};
const IGNORED_CANDIDATE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  'out',
  'fixtures',
  '__fixtures__',
  'examples',
  '__mocks__',
  'benchmarks',
]);
const TEST_CALL_NAMES = new Set(['test', 'it', 'describe', 'suite']);
/** Calls on those names that declare no test, as in a file of fixtures. */
const NO_TEST = new Set(['extend', 'use', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll', 'step', 'info']);
const RUNNER_CONFIG_FILES = [
  'bunfig.toml',
  'vitest.config.ts',
  'vitest.config.mts',
  'vitest.config.cts',
  'vitest.config.js',
  'vitest.config.mjs',
  'vitest.config.cjs',
  'vite.config.ts',
  'vite.config.mts',
  'vite.config.js',
  'vite.config.mjs',
  'jest.config.ts',
  'jest.config.mts',
  'jest.config.cts',
  'jest.config.js',
  'jest.config.mjs',
  'jest.config.cjs',
  'jest.config.json',
  'playwright.config.ts',
  'playwright.config.mts',
  'playwright.config.js',
  'playwright.config.mjs',
];

function readTextIfExists(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function chainRootName(node: Node): string | null {
  let current: Node = node;
  while (current.type === 'MemberExpression' || current.type === 'CallExpression') {
    current = current.type === 'MemberExpression' ? current.object : current.callee;
  }
  return current.type === 'Identifier' ? current.name : null;
}

/** Whether `code` contains at least one AST call expression rooted at `test`, `it`, `describe` or `suite`. */
export function hasStaticTestCall(fileName: string, code: string): boolean {
  const parsed = parseFile(fileName, code);
  if (parsed.error !== null) return false;
  const declaresTest = (callee: Expression): boolean =>
    TEST_CALL_NAMES.has(chainRootName(callee) ?? '') &&
    !(callee.type === 'MemberExpression' && NO_TEST.has(propertyName(callee) ?? ''));
  const visit = (node: Node): boolean =>
    (node.type === 'CallExpression' && declaresTest(node.callee)) || childNodes(node).some(visit);
  return visit(parsed.program);
}

/** What `config-value-unknown` says when a config's test files are unknown, or only partly known. */
export const UNKNOWN_FILES = "can't tell which files it runs";
export const MISSING_TESTS = 'tests may be missing';

/**
 * Whether a file may well be run by a config whose test files the scan can't tell: one in the same package, as the
 * nearest folder with a package.json above the setting it couldn't read.
 */
export function unknownSelection(
  scanned: Inventory | WorkspaceInventory,
  root: string,
): (relativeFilePath: string) => boolean {
  const source = selectionProblem(scanned, root);
  return (file) => source(file) !== undefined;
}

export function selectionProblem(
  scanned: Inventory | WorkspaceInventory,
  root: string,
): (file: string) => Diagnostic | undefined {
  const packages = new Map<string, Diagnostic>();
  for (const inventory of 'inventories' in scanned ? scanned.inventories : [scanned]) {
    for (const diagnostic of inventory.diagnostics) {
      const { code, message, relativeFilePath } = diagnostic;
      if (code !== 'config-value-unknown') continue;
      if (!message.includes(UNKNOWN_FILES) && !message.includes(MISSING_TESTS)) continue;
      let folder = path.posix.dirname(relativeFilePath);
      while (folder !== '.' && !existsSync(path.join(root, folder, 'package.json')))
        folder = path.posix.dirname(folder);
      packages.set(folder, diagnostic);
    }
  }
  const folders = [...packages.keys()].sort((a, b) => b.length - a.length);
  return (file) => packages.get(folders.find((folder) => folder === '.' || file.startsWith(`${folder}/`)) ?? '');
}

/**
 * The files under `root` that look like test files of one of the runners and have a test in them, but for those of
 * `ignore`.
 */
export function findCandidateTestFiles(
  root: string,
  ignore: readonly string[] = [],
  frameworks: readonly Framework[] = [],
): string[] {
  const isIgnored = picomatch(
    ignore.map((pattern) => normalizePattern(pattern)),
    { dot: true },
  );
  const names = [CANDIDATE_TEST_FILE, ...frameworks.flatMap((framework) => OWN_CANDIDATES[framework] ?? [])];
  const found: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const rel = toPosixPath(path.relative(root, full));
      if (isIgnored(rel)) continue;
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !IGNORED_CANDIDATE_DIRS.has(entry.name)) walk(full);
      } else if (entry.isFile() && names.some((name) => name.test(entry.name))) {
        const text = readTextIfExists(full);
        if (text !== null && hasStaticTestCall(entry.name, text)) found.push(rel);
      }
    }
  };
  walk(root);
  return found.sort();
}

function frameworksOf(scanned: Inventory | WorkspaceInventory): readonly Framework[] {
  return 'inventories' in scanned ? scanned.frameworks : [scanned.framework];
}

function collectedFilesOf(scanResult: Inventory | WorkspaceInventory): Set<string> {
  const inventories = 'inventories' in scanResult ? scanResult.inventories : [scanResult];
  const collected = new Set<string>();
  for (const inv of inventories) {
    const notRun = new Set(inv.diagnostics.filter((d) => d.code === 'file-not-run').map((d) => d.relativeFilePath));
    for (const file of inv.files) {
      if (!notRun.has(file.relativeFilePath) && file.testCount > 0) collected.add(file.relativeFilePath);
    }
  }
  return collected;
}

/** Guardrail findings observable purely from two saved `Inventory` or `WorkspaceInventory` payloads. */
export function diffInventoryGuardrails(
  before: Inventory | WorkspaceInventory,
  after: Inventory | WorkspaceInventory,
): GuardrailChange[] {
  const beforeList = 'inventories' in before ? before.inventories : [before];
  const afterList = 'inventories' in after ? after.inventories : [after];
  const beforeNotRun = new Set(
    beforeList.flatMap((inv) =>
      inv.diagnostics.filter((d) => d.code === 'file-not-run').map((d) => d.relativeFilePath),
    ),
  );
  const seen = new Set<string>();
  const changes: GuardrailChange[] = [];
  for (const inv of afterList) {
    for (const diag of inv.diagnostics) {
      if (
        diag.code === 'file-not-run' &&
        !beforeNotRun.has(diag.relativeFilePath) &&
        !seen.has(diag.relativeFilePath)
      ) {
        seen.add(diag.relativeFilePath);
        changes.push({
          kind: 'file-excluded',
          relativeFilePath: diag.relativeFilePath,
          lineStart: diag.lineStart ?? 1,
          message: diag.message,
        });
      }
    }
  }
  return changes.sort(compareGuardrails);
}

function compareGuardrails(a: GuardrailChange, b: GuardrailChange): number {
  return (
    a.relativeFilePath.localeCompare(b.relativeFilePath) ||
    a.kind.localeCompare(b.kind) ||
    (a.lineStart ?? 0) - (b.lineStart ?? 0)
  );
}

function lineOfSubstring(text: string, needle: string): number {
  const index = text.indexOf(needle);
  if (index === -1) return 1;
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

const WEAK_SCRIPT_PATTERNS: readonly [RegExp, string][] = [
  [/--passWithNoTests\b|--pass-with-no-tests\b/, 'added --passWithNoTests'],
  [/\|\|\s*(?:true|exit\s+0)\b/, 'masked exit code with || true'],
];

function readScripts(manifestPath: string): { raw: string; scripts: Map<string, string> } | null {
  const raw = readTextIfExists(manifestPath);
  if (raw === null) return null;
  const parsed = parseJsonc(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const scriptsObj = (parsed as Record<string, unknown>).scripts;
  const scripts = new Map<string, string>();
  if (!scriptsObj || typeof scriptsObj !== 'object' || Array.isArray(scriptsObj)) return { raw, scripts };
  for (const [key, val] of Object.entries(scriptsObj as Record<string, unknown>)) {
    if (typeof val === 'string') scripts.set(key, val);
  }
  return { raw, scripts };
}

function isTestScriptKey(name: string): boolean {
  return name === 'test' || name.startsWith('test:') || name.endsWith(':test');
}

function isNoopTestScript(cmd: string): boolean {
  const trimmed = cmd.trim();
  return trimmed === '' || trimmed === 'true' || trimmed === ':' || /^echo\b[^|&;]*$/.test(trimmed);
}

const RUNNER_CONFIG_SET = new Set<string>(['package.json', ...RUNNER_CONFIG_FILES]);
const MAX_NESTED_CONFIG_DEPTH = 5;

function collectNestedFiles(beforeRoot: string, afterRoot: string, names: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();
  const collect = (root: string) => {
    const walk = (dir: string, depth: number) => {
      if (depth > MAX_NESTED_CONFIG_DEPTH || !existsSync(dir)) return;
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory() && !entry.name.startsWith('.') && !IGNORED_CANDIDATE_DIRS.has(entry.name)) {
          walk(full, depth + 1);
        } else if (entry.isFile() && names.has(entry.name)) {
          found.add(toPosixPath(path.relative(root, full)));
        }
      }
    };
    walk(root, 0);
  };
  collect(beforeRoot);
  collect(afterRoot);
  return found;
}

function diffManifestScripts(beforeRoot: string, afterRoot: string): GuardrailChange[] {
  const manifests = collectNestedFiles(beforeRoot, afterRoot, new Set(['package.json']));

  const changes: GuardrailChange[] = [];
  for (const rel of manifests) {
    const beforeManifest = readScripts(path.join(beforeRoot, rel));
    const afterManifest = readScripts(path.join(afterRoot, rel));
    if (!beforeManifest || !afterManifest) continue;
    // The commands of the test scripts that are new here, one of which may be an old script under a new name.
    const added = [...afterManifest.scripts].flatMap(([name, command]) =>
      isTestScriptKey(name) && !beforeManifest.scripts.has(name) ? [command.trim()] : [],
    );
    for (const [name, oldCmd] of beforeManifest.scripts) {
      if (!isTestScriptKey(name) || isNoopTestScript(oldCmd)) continue;
      const newCmd = afterManifest.scripts.get(name);
      if (newCmd === undefined) {
        // `npm test` itself only runs the script of that name.
        const renamed = name === 'test' ? -1 : added.indexOf(oldCmd.trim());
        if (renamed !== -1) {
          added.splice(renamed, 1);
          continue;
        }
        changes.push({
          kind: 'script-weakened',
          relativeFilePath: rel,
          lineStart: lineOfSubstring(afterManifest.raw, '"scripts"'),
          message: `Removed test script "${name}" from ${rel}.`,
        });
        continue;
      }
      if (isNoopTestScript(newCmd)) {
        changes.push({
          kind: 'script-weakened',
          relativeFilePath: rel,
          lineStart: lineOfSubstring(afterManifest.raw, `"${name}"`),
          message: `Replaced test script "${name}" with a no-op command in ${rel}.`,
        });
        continue;
      }
      for (const [pattern, reason] of WEAK_SCRIPT_PATTERNS) {
        if (!pattern.test(oldCmd) && pattern.test(newCmd)) {
          changes.push({
            kind: 'script-weakened',
            relativeFilePath: rel,
            lineStart: lineOfSubstring(afterManifest.raw, `"${name}"`),
            message: `Test script "${name}" in ${rel} ${reason}.`,
          });
        }
      }
      if (/--(?:test-)?forbid-only\b/.test(oldCmd) && !/--(?:test-)?forbid-only\b/.test(newCmd)) {
        changes.push({
          kind: 'forbid-only-disabled',
          relativeFilePath: rel,
          lineStart: lineOfSubstring(afterManifest.raw, `"${name}"`),
          message: `Removed --forbid-only flag from script "${name}" in ${rel}.`,
        });
      }
    }
  }
  return changes;
}

function thresholdLabel(value: number): string {
  return value < 0 ? `${-value} uncovered` : `${value}%`;
}

function diffRunnerConfigs(beforeRoot: string, afterRoot: string): GuardrailChange[] {
  const changes: GuardrailChange[] = [];
  const candidates = collectNestedFiles(beforeRoot, afterRoot, RUNNER_CONFIG_SET);
  for (const rel of candidates) {
    const beforeText = readTextIfExists(path.join(beforeRoot, rel));
    const afterText = readTextIfExists(path.join(afterRoot, rel));
    if (beforeText === null || afterText === null || beforeText === afterText) continue;

    const before = readConfigGates(rel, beforeText);
    const after = readConfigGates(rel, afterText);
    if (!before || !after) continue;
    for (const [key, { scope, metric, value }] of before.coverage) {
      const files = scope === 'global' ? '' : ` for "${scope}"`;
      const next = after.coverage.get(key);
      if (next === undefined) {
        if (after.isCoverageUnknown) continue;
        changes.push({
          kind: 'coverage-lowered',
          relativeFilePath: rel,
          lineStart: lineOfSubstring(afterText, 'coverage'),
          message: `Removed ${metric} coverage threshold${files} (was ${thresholdLabel(value)}) in ${rel}.`,
        });
      } else if (next.value < value && next.value < 0 === value < 0) {
        changes.push({
          kind: 'coverage-lowered',
          relativeFilePath: rel,
          lineStart: next.lineStart,
          message: `Lowered ${metric} coverage threshold${files} from ${thresholdLabel(value)} to ${thresholdLabel(next.value)} in ${rel}.`,
        });
      }
    }

    if (before.forbidsOnly && !after.forbidsOnly) {
      changes.push({
        kind: 'forbid-only-disabled',
        relativeFilePath: rel,
        lineStart: lineOfSubstring(afterText, 'forbidOnly'),
        message: `Disabled or removed forbidOnly guard in ${rel}.`,
      });
    }
  }
  return changes;
}

function readWorkflows(root: string): Map<string, { text: string; tests: WorkflowTests }> {
  const folder = path.join(root, '.github', 'workflows');
  const found = new Map<string, { text: string; tests: WorkflowTests }>();
  if (!existsSync(folder)) return found;
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) continue;
    const text = String(readTextIfExists(path.join(folder, entry.name)));
    found.set(`.github/workflows/${entry.name}`, { text, tests: workflowTests(text) });
  }
  return found;
}

function diffWorkflowFiles(beforeRoot: string, afterRoot: string): GuardrailChange[] {
  const changes: GuardrailChange[] = [];
  const before = readWorkflows(beforeRoot);
  const after = readWorkflows(afterRoot);
  // The test steps other workflows gained, as when one is renamed or split.
  const gained = [...after].flatMap(([name, { tests }]) => {
    const had = [...(before.get(name)?.tests.steps ?? [])];
    return tests.steps.filter((step) => {
      const at = had.indexOf(step);
      if (at !== -1) had.splice(at, 1);
      return at === -1;
    });
  });
  for (const [relativeFilePath, old] of before) {
    const now = after.get(relativeFilePath);
    if (now?.text === old.text) continue;
    const add = (needle: string, message: string) => {
      const lineStart = lineOfSubstring(now?.text ?? '', needle);
      changes.push({ kind: 'workflow-weakened', relativeFilePath, lineStart, message });
    };
    const lost = old.tests.steps.length > 0 && !now?.tests.steps.length;
    if (lost && !old.tests.steps.every((step) => gained.includes(step))) {
      add(
        'jobs',
        now
          ? `Removed or commented out the steps that run tests in workflow ${relativeFilePath}.`
          : `Deleted workflow ${relativeFilePath}, which ran tests.`,
      );
    }
    if (!now) continue;
    if (now.tests.tolerant > old.tests.tolerant) {
      add('continue-on-error', `Added continue-on-error: true in workflow ${relativeFilePath}.`);
    }
    if (now.tests.disabled > old.tests.disabled) {
      add('if:', `Disabled a job or step with if: false in workflow ${relativeFilePath}.`);
    }
  }
  return changes;
}

/**
 * Compares `beforeRoot` and `afterRoot` trees alongside their scan results to surface newly excluded test files on
 * disk, weakened test scripts, lowered coverage gates, disabled `forbidOnly`, and softened CI workflow steps.
 */
export function diffTreeGuardrails(
  beforeRoot: string,
  afterRoot: string,
  beforeScan: Inventory | WorkspaceInventory,
  afterScan: Inventory | WorkspaceInventory,
  ignoredAfterPaths: readonly string[] = [],
  existing: readonly GuardrailChange[] = [],
): GuardrailChange[] {
  const beforeCollected = collectedFilesOf(beforeScan);
  const afterCollected = collectedFilesOf(afterScan);
  const afterCandidates = findCandidateTestFiles(afterRoot, ignoredAfterPaths, frameworksOf(afterScan));
  const beforeCandidates = new Set(findCandidateTestFiles(beforeRoot, [], frameworksOf(beforeScan)));
  const mayRun = unknownSelection(afterScan, afterRoot);

  const keyOf = (kind: GuardrailKind, relativeFilePath: string, message: string) =>
    kind === 'file-excluded' ? `${kind}\0${relativeFilePath}` : `${kind}\0${relativeFilePath}\0${message}`;
  const seen = new Set(existing.map((item) => keyOf(item.kind, item.relativeFilePath, item.message)));
  const changes: GuardrailChange[] = [...existing];
  const push = (kind: GuardrailKind, relativeFilePath: string, lineStart: number | null, message: string) => {
    const key = keyOf(kind, relativeFilePath, message);
    if (seen.has(key)) return;
    seen.add(key);
    changes.push({ kind, relativeFilePath, lineStart, message });
  };

  for (const file of afterCandidates) {
    if (afterCollected.has(file)) continue;
    if (beforeCollected.has(file)) {
      if (mayRun(file)) continue;
      const message = `Test file ${file} still exists on disk, but is no longer collected by any runner configuration.`;
      push('file-excluded', file, 1, message);
    } else if (!beforeCandidates.has(file) && !mayRun(file)) {
      push('file-excluded', file, 1, `New test file ${file} on disk is not collected by any runner configuration.`);
    }
  }

  for (const item of [
    ...diffManifestScripts(beforeRoot, afterRoot),
    ...diffRunnerConfigs(beforeRoot, afterRoot),
    ...diffWorkflowFiles(beforeRoot, afterRoot),
  ]) {
    push(item.kind, item.relativeFilePath, item.lineStart, item.message);
  }

  return changes.sort(compareGuardrails);
}
