import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parseFile } from './parse.ts';
import { childNodes } from './ast.ts';
import { parseJsonc } from './resolve.ts';
import { toPosixPath } from './options.ts';
import type { GuardrailChange, GuardrailKind, Inventory, WorkspaceInventory } from './types.ts';
import type { Node } from 'oxc-parser';

const CANDIDATE_TEST_FILE = /\.(?:test|spec|cy|e2e)\.[cm]?[jt]sx?$/i;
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
const RUNNER_CONFIG_FILES = [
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
  const visit = (node: Node): boolean =>
    (node.type === 'CallExpression' && TEST_CALL_NAMES.has(chainRootName(node.callee) ?? '')) ||
    childNodes(node).some(visit);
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
  const packages = new Set<string>();
  for (const inventory of 'inventories' in scanned ? scanned.inventories : [scanned]) {
    for (const { code, message, relativeFilePath } of inventory.diagnostics) {
      if (code !== 'config-value-unknown') continue;
      if (!message.includes(UNKNOWN_FILES) && !message.includes(MISSING_TESTS)) continue;
      let folder = path.posix.dirname(relativeFilePath);
      while (folder !== '.' && !existsSync(path.join(root, folder, 'package.json')))
        folder = path.posix.dirname(folder);
      packages.add(folder);
    }
  }
  return (file) => [...packages].some((folder) => folder === '.' || file.startsWith(`${folder}/`));
}

/** Lists candidate test files under `root` that contain test calls on disk. */
export function findCandidateTestFiles(root: string, ignoreSet: ReadonlySet<string> = new Set()): string[] {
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
      if (ignoreSet.has(rel)) continue;
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !IGNORED_CANDIDATE_DIRS.has(entry.name)) walk(full);
      } else if (entry.isFile() && CANDIDATE_TEST_FILE.test(entry.name)) {
        const text = readTextIfExists(full);
        if (text !== null && hasStaticTestCall(entry.name, text)) found.push(rel);
      }
    }
  };
  walk(root);
  return found.sort();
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

function collectNestedFiles(beforeRoot: string, afterRoot: string, names: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();
  const collect = (root: string) => {
    const walk = (dir: string, depth: number) => {
      if (depth > 3 || !existsSync(dir)) return;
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
    for (const [name, oldCmd] of beforeManifest.scripts) {
      if (!isTestScriptKey(name) || isNoopTestScript(oldCmd)) continue;
      const newCmd = afterManifest.scripts.get(name);
      if (newCmd === undefined) {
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

const COVERAGE_METRICS = ['lines', 'functions', 'branches', 'statements'] as const;

function extractCoverageThresholds(text: string): Map<string, number> {
  const map = new Map<string, number>();
  // Only inspect blocks that mention coverage thresholds so unrelated `lines:` properties are ignored.
  if (!/coverage/i.test(text)) return map;
  for (const metric of COVERAGE_METRICS) {
    const regex = new RegExp(`["']?\\b${metric}\\b["']?\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`, 'g');
    for (const match of text.matchAll(regex)) {
      const value = Number(match[1]);
      const prev = map.get(metric);
      if (prev === undefined || value > prev) map.set(metric, value);
    }
  }
  return map;
}

function hasForbidOnlyEnabled(text: string): boolean {
  return /\bforbidOnly\s*:\s*(?:true|Boolean\(process\.env\.CI\)|!!process\.env\.CI)/.test(text);
}

function hasForbidOnlyDisabled(text: string): boolean {
  return /\bforbidOnly\s*:\s*false\b/.test(text) || !/\bforbidOnly\b/.test(text);
}

function diffRunnerConfigs(beforeRoot: string, afterRoot: string): GuardrailChange[] {
  const changes: GuardrailChange[] = [];
  const candidates = collectNestedFiles(beforeRoot, afterRoot, RUNNER_CONFIG_SET);
  for (const rel of candidates) {
    const beforeText = readTextIfExists(path.join(beforeRoot, rel));
    const afterText = readTextIfExists(path.join(afterRoot, rel));
    if (beforeText === null || afterText === null || beforeText === afterText) continue;

    const beforeCov = extractCoverageThresholds(beforeText);
    const afterCov = extractCoverageThresholds(afterText);
    for (const [metric, oldVal] of beforeCov) {
      const newVal = afterCov.get(metric);
      if (newVal === undefined) {
        changes.push({
          kind: 'coverage-lowered',
          relativeFilePath: rel,
          lineStart: lineOfSubstring(afterText, 'coverage'),
          message: `Removed ${metric} coverage threshold (was ${oldVal}%) in ${rel}.`,
        });
      } else if (newVal < oldVal) {
        changes.push({
          kind: 'coverage-lowered',
          relativeFilePath: rel,
          lineStart: lineOfSubstring(afterText, metric),
          message: `Lowered ${metric} coverage threshold from ${oldVal}% to ${newVal}% in ${rel}.`,
        });
      }
    }

    if (hasForbidOnlyEnabled(beforeText) && hasForbidOnlyDisabled(afterText)) {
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

function diffWorkflowFiles(beforeRoot: string, afterRoot: string): GuardrailChange[] {
  const changes: GuardrailChange[] = [];
  const dir = path.join(afterRoot, '.github', 'workflows');
  if (!existsSync(dir)) return changes;
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(?:yml|yaml)$/i.test(entry.name)) continue;
    const rel = `.github/workflows/${entry.name}`;
    const beforeText = readTextIfExists(path.join(beforeRoot, rel));
    const afterText = readTextIfExists(path.join(afterRoot, rel));
    if (beforeText === null || afterText === null || beforeText === afterText) continue;

    const countMatches = (text: string, re: RegExp) => [...text.matchAll(re)].length;
    const continueOnError = /^\s*(?:-\s*)?continue-on-error\s*:\s*true\b/gm;
    if (countMatches(afterText, continueOnError) > countMatches(beforeText, continueOnError)) {
      changes.push({
        kind: 'workflow-weakened',
        relativeFilePath: rel,
        lineStart: lineOfSubstring(afterText, 'continue-on-error'),
        message: `Added continue-on-error: true in workflow ${rel}.`,
      });
    }
    const disabledIf = /^\s*(?:-\s*)?if\s*:\s*(?:false|\$\{\{\s*false\s*\}\})\s*$/gm;
    if (countMatches(afterText, disabledIf) > countMatches(beforeText, disabledIf)) {
      changes.push({
        kind: 'workflow-weakened',
        relativeFilePath: rel,
        lineStart: lineOfSubstring(afterText, 'if:'),
        message: `Disabled a job or step with if: false in workflow ${rel}.`,
      });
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
  const ignoreSet = new Set(ignoredAfterPaths);
  const beforeCollected = collectedFilesOf(beforeScan);
  const afterCollected = collectedFilesOf(afterScan);
  const afterCandidates = findCandidateTestFiles(afterRoot, ignoreSet);
  const beforeCandidates = new Set(findCandidateTestFiles(beforeRoot));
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
      const message = mayRun(file)
        ? `Test file ${file} still exists on disk, but its runner configuration changed so that the scan can't tell whether it still runs.`
        : `Test file ${file} still exists on disk, but is no longer collected by any runner configuration.`;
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
