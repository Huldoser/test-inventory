import path from 'node:path';
import type { InventoryDiff, WorkspaceDiff } from './diff.ts';
import {
  gateFindings,
  incompleteWarnings,
  type DiffFindingCategory,
  type DiffFindingsOptions,
} from './diff-findings.ts';
import { gitIgnoredGlobs } from './git.ts';
import { findCandidateTestFiles, unknownSelection } from './guardrails.ts';
import { checkObject, OptionsError, type WorkspaceScanOptions } from './options.ts';
import type {
  AuditReport,
  AuditTestFinding,
  AuditUncollectedFile,
  Diagnostic,
  Framework,
  HookCounts,
  Inventory,
  SharedHookWait,
  SuiteRecord,
  TestRecord,
  WorkspaceInventory,
} from './types.ts';
import { toolVersion } from './version.ts';
import { scanWorkspace } from './workspace.ts';

export type { AuditFixedWaits, AuditReport, AuditTestFinding, AuditUncollectedFile } from './types.ts';

/** Categories inside an `AuditReport` that `--fail-on` can gate on. */
export type AuditFailCategory =
  | 'uncollected'
  | 'focused'
  | 'unawaited'
  | 'vacuous'
  | 'ineffective'
  | 'empty'
  | 'no-assertions'
  | 'skipped'
  | 'skipped-without-reason'
  | 'fixed-waits'
  | 'scan-errors'
  | 'any';

/** Categories inside an `InventoryDiff` or `WorkspaceDiff` that `diff --fail-on` can gate on. */
export type DiffFailCategory = DiffFindingCategory | 'any';

const AUDIT_FAIL_CATEGORIES: readonly AuditFailCategory[] = [
  'uncollected',
  'focused',
  'unawaited',
  'vacuous',
  'ineffective',
  'empty',
  'no-assertions',
  'skipped',
  'skipped-without-reason',
  'fixed-waits',
  'scan-errors',
  'any',
];

const DIFF_CATEGORIES: readonly DiffFindingCategory[] = [
  'focused',
  'newly-skipped',
  'removed',
  'assertions-weakened',
  'vacuous',
  'unawaited',
  'ineffective',
  'expected-to-fail',
  'retries-raised',
  'fixed-waits',
  'empty',
  'no-assertions',
  'uncollected',
  'guardrails',
];

function toFinding(framework: Framework, test: TestRecord, detail: string | null = null): AuditTestFinding {
  return {
    framework,
    id: test.id,
    relativeFilePath: test.relativeFilePath,
    lineStart: test.lineStart,
    fullName: test.fullName,
    detail,
  };
}

function hasSharedHook(hooks: HookCounts): boolean {
  return hooks.beforeAll + hooks.afterAll + hooks.aroundAll > 0;
}

/**
 * The fixed waits in the `beforeAll`, `afterAll` and `aroundAll` hooks of an inventory, each counted once. A test only
 * says what those of its file and its suites come to, so each level adds what it waits more than the one around it. When
 * every describe in a level has a hook and nothing else is there, that can be less than the hooks wait, never more.
 */
function sharedHookMsOf({ files, suites, tests }: Inventory): number {
  const direct = new Map<string, number>();
  for (const { relativeFilePath, suiteId, fixedWaits } of tests) {
    if (!fixedWaits) continue;
    const level = suiteId ?? relativeFilePath;
    direct.set(level, Math.max(direct.get(level) ?? 0, fixedWaits.sharedHookMs));
  }
  const inside = new Map<string, SuiteRecord[]>();
  for (const suite of suites) {
    const level = suite.parentId ?? suite.relativeFilePath;
    inside.set(level, [...(inside.get(level) ?? []), suite]);
  }
  const suitesIn = (level: string) => inside.get(level) ?? [];
  /** The least any test in a level waits; infinite without tests. */
  const least = (level: string): number =>
    direct.get(level) ?? Math.min(...suitesIn(level).map((suite) => least(suite.id)));
  const added = (level: string, hooks: HookCounts, around: number): number => {
    if (least(level) === Infinity) return 0;
    // Without a test of its own, a level with a hook waits what all the suites in it have in common.
    const here = Math.max(around, direct.get(level) ?? (hasSharedHook(hooks) ? least(level) : around));
    return suitesIn(level).reduce((sum, suite) => sum + added(suite.id, suite.hooks, here), here - around);
  };
  return files.reduce((sum, file) => sum + added(file.relativeFilePath, file.hooks, 0), 0);
}

/**
 * Builds an `AuditReport` from an existing `WorkspaceInventory`, with the test files on disk that no runner collects when
 * given the root to look in, and the globs to `ignore` there.
 */
export function buildAuditReport(
  workspace: WorkspaceInventory,
  root?: string,
  ignore: readonly string[] = [],
): AuditReport {
  const collected = new Set<string>();
  const notRunFiles = new Set<string>();
  const unknownFiles: AuditUncollectedFile[] = [];
  const focusedTests: AuditTestFinding[] = [];
  const unawaitedAssertions: AuditTestFinding[] = [];
  const vacuousAssertions: AuditTestFinding[] = [];
  const ineffectiveAssertions: AuditTestFinding[] = [];
  const emptyTests: AuditTestFinding[] = [];
  const assertionlessTests: AuditTestFinding[] = [];
  const skippedWithoutReason: AuditTestFinding[] = [];
  const skippedTests: AuditTestFinding[] = [];
  const sharedHooks: AuditTestFinding[] = [];
  const waitFindings: { ms: number; finding: AuditTestFinding }[] = [];
  let waitTestCount = 0;
  let totalPerTestMs = 0;
  let totalSharedHookMs = 0;
  const scanErrors: Diagnostic[] = [];
  const seenErrors = new Set<string>();

  for (const inv of workspace.inventories) {
    if (inv.files.some((file) => file.sharedHookWaits === null)) totalSharedHookMs += sharedHookMsOf(inv);
    else
      for (const file of inv.files) {
        for (const {
          framework,
          id,
          relativeFilePath,
          lineStart,
          fullName,
          detail,
          ms,
        } of file.sharedHookWaits as SharedHookWait[]) {
          totalSharedHookMs += ms;
          sharedHooks.push({ framework, id, relativeFilePath, lineStart, fullName, detail });
        }
      }
    const invNotRun = new Set(inv.diagnostics.filter((d) => d.code === 'file-not-run').map((d) => d.relativeFilePath));
    for (const filePath of invNotRun) notRunFiles.add(filePath);
    for (const file of inv.files) {
      if (!invNotRun.has(file.relativeFilePath) && file.testCount > 0) collected.add(file.relativeFilePath);
    }
    for (const diag of inv.diagnostics) {
      if (diag.level === 'error') {
        const key = `${diag.code}\0${diag.relativeFilePath}\0${diag.lineStart ?? 0}\0${diag.message}`;
        if (!seenErrors.has(key)) {
          seenErrors.add(key);
          scanErrors.push(diag);
        }
      }
    }
    for (const test of inv.tests) {
      if (test.isOnly) focusedTests.push(toFinding(inv.framework, test));
      if (test.unawaitedAssertionCount > 0) {
        unawaitedAssertions.push(toFinding(inv.framework, test, `${test.unawaitedAssertionCount} unawaited`));
      }
      if (test.vacuousAssertionCount > 0) {
        vacuousAssertions.push(toFinding(inv.framework, test, `${test.vacuousAssertionCount} vacuous`));
      }
      if (test.ineffectiveAssertionCount > 0) {
        ineffectiveAssertions.push(toFinding(inv.framework, test, `${test.ineffectiveAssertionCount} can't fail`));
      }
      if (test.state === 'active' && !test.isTypeTest && !test.isBenchmark) {
        if (test.hasEmptyBody) emptyTests.push(toFinding(inv.framework, test));
        else if (test.assertionCount === 0 && test.hasAssertionCall === false) {
          assertionlessTests.push(toFinding(inv.framework, test));
        }
      }
      if (test.state === 'skip' || test.state === 'fixme' || test.state === 'todo') {
        skippedTests.push(toFinding(inv.framework, test, test.reason ?? test.condition ?? test.state));
        // A test still to be written says so itself, and a comment above a skipped one is taken for its reason.
        if (test.state !== 'todo' && test.reason === null && test.comments.length === 0) {
          skippedWithoutReason.push(toFinding(inv.framework, test, test.condition ?? test.state));
        }
      }
      if (test.fixedWaits && (test.fixedWaits.perTestMs > 0 || test.fixedWaits.hasNonLiteral)) {
        waitTestCount++;
        totalPerTestMs += test.fixedWaits.perTestMs;
        const label =
          test.fixedWaits.perTestMs > 0 && test.fixedWaits.hasNonLiteral
            ? `${test.fixedWaits.perTestMs}ms + dynamic wait`
            : test.fixedWaits.perTestMs > 0
              ? `${test.fixedWaits.perTestMs}ms`
              : 'dynamic wait';
        waitFindings.push({ ms: test.fixedWaits.perTestMs, finding: toFinding(inv.framework, test, label) });
      }
    }
  }

  for (const filePath of collected) notRunFiles.delete(filePath);
  if (root !== undefined) {
    const resolvedRoot = path.resolve(root);
    const mayRun = unknownSelection(workspace, resolvedRoot);
    const ignored = [...ignore, ...gitIgnoredGlobs(resolvedRoot)];
    for (const candidate of findCandidateTestFiles(resolvedRoot, ignored, workspace.frameworks)) {
      if (collected.has(candidate) || notRunFiles.has(candidate)) continue;
      if (mayRun(candidate)) unknownFiles.push({ relativeFilePath: candidate });
      else notRunFiles.add(candidate);
    }
  }

  const uncollectedFiles = [...notRunFiles].sort().map((relativeFilePath) => ({ relativeFilePath }));
  waitFindings.sort((a, b) => b.ms - a.ms);

  return {
    schemaVersion: 1,
    tool: { name: 'test-inventory', version: toolVersion },
    frameworks: workspace.frameworks,
    summary: workspace.summary,
    findings: {
      uncollectedFiles,
      unknownFiles,
      focusedTests,
      unawaitedAssertions,
      vacuousAssertions,
      ineffectiveAssertions,
      emptyTests,
      assertionlessTests,
      skippedWithoutReason,
      skippedTests,
      fixedWaits: {
        testCount: waitTestCount,
        totalPerTestMs,
        totalSharedHookMs,
        sharedHooks,
        tests: waitFindings.map((item) => item.finding),
      },
      scanErrors,
    },
  };
}

/** Scans all detected runners and candidate test files under `options.root` and returns an `AuditReport`. */
export async function auditWorkspace(options: WorkspaceScanOptions = {}): Promise<AuditReport> {
  const checked = checkObject(options, 'options');
  const workspace = await scanWorkspace(options);
  const root = typeof checked.root === 'string' && checked.root !== '' ? path.resolve(checked.root) : process.cwd();
  return buildAuditReport(workspace, options.patterns === undefined ? root : undefined, options.ignore);
}

/** Formats an `AuditReport` as a concise human-readable terminal/Markdown scorecard. */
export function formatAuditText(report: AuditReport, maxPerSection = 10): string {
  const runners = report.frameworks.length > 0 ? report.frameworks.join(', ') : 'none detected';
  const { summary, findings } = report;
  const lines: string[] = [
    `Test Suite Audit (${runners})`,
    `${summary.testCount} tests across ${summary.fileCount} collected files (${summary.activeCount} active, ${summary.skipCount} skipped, ${summary.fixmeCount} fixme, ${summary.todoCount} todo)`,
  ];

  const showFindings = (heading: string, list: readonly AuditTestFinding[]) => {
    if (list.length === 0) return;
    lines.push('', `${heading} (${list.length}):`);
    for (const item of list.slice(0, maxPerSection)) {
      const suffix = item.detail ? ` [${item.detail}]` : '';
      lines.push(`  - ${item.relativeFilePath}:${item.lineStart} — ${item.fullName}${suffix}`);
    }
    if (list.length > maxPerSection) lines.push(`  - ...and ${list.length - maxPerSection} more`);
  };

  const showFiles = (heading: string, list: readonly AuditUncollectedFile[]) => {
    if (list.length === 0) return;
    lines.push('', `${heading} (${list.length}):`);
    for (const item of list.slice(0, maxPerSection)) lines.push(`  - ${item.relativeFilePath}`);
    if (list.length > maxPerSection) lines.push(`  - ...and ${list.length - maxPerSection} more`);
  };
  showFiles('Uncollected test files on disk', findings.uncollectedFiles);

  showFindings('Focused tests (.only)', findings.focusedTests);
  showFindings('Unawaited async assertions', findings.unawaitedAssertions);
  showFindings('Vacuous assertions (always pass)', findings.vacuousAssertions);
  showFindings("Assertions that can't fail the test", findings.ineffectiveAssertions);
  showFindings('Empty active tests', findings.emptyTests);
  showFindings('Active tests without recognized assertions', findings.assertionlessTests);
  showFindings('Disabled tests without a reason', findings.skippedWithoutReason);

  const { totalPerTestMs, totalSharedHookMs } = findings.fixedWaits;
  const waitLocations = [...findings.fixedWaits.sharedHooks, ...findings.fixedWaits.tests];
  const hasFixedWaits = waitLocations.length > 0 || totalSharedHookMs > 0;
  if (hasFixedWaits) {
    const seconds = (totalPerTestMs / 1000).toFixed(1);
    const shared = totalSharedHookMs > 0 ? `, ${(totalSharedHookMs / 1000).toFixed(1)}s in shared hooks` : '';
    lines.push(
      '',
      `Fixed waits / sleeps (${findings.fixedWaits.testCount} tests, ${seconds}s per-test total${shared}):`,
    );
    for (const item of waitLocations.slice(0, maxPerSection)) {
      lines.push(`  - ${item.relativeFilePath}:${item.lineStart} — ${item.fullName} [${item.detail as string}]`);
    }
    if (waitLocations.length > maxPerSection) {
      lines.push(`  - ...and ${waitLocations.length - maxPerSection} more`);
    }
  }

  showFiles("Test files the scan can't tell about, as their config could not be read", findings.unknownFiles);

  if (findings.scanErrors.length > 0) {
    lines.push('', `Scanner errors (${findings.scanErrors.length}):`);
    for (const err of findings.scanErrors.slice(0, maxPerSection)) {
      const loc = err.lineStart !== null ? `${err.relativeFilePath}:${err.lineStart}` : err.relativeFilePath;
      lines.push(`  - ${loc} [${err.code}] ${err.message}`);
    }
  }

  const issueCount =
    findings.uncollectedFiles.length +
    findings.focusedTests.length +
    findings.unawaitedAssertions.length +
    findings.vacuousAssertions.length +
    findings.ineffectiveAssertions.length +
    findings.emptyTests.length +
    findings.assertionlessTests.length +
    findings.skippedWithoutReason.length +
    (hasFixedWaits ? 1 : 0) +
    findings.scanErrors.length;

  if (issueCount === 0) {
    lines.push('', 'No uncollected specs, focused tests, assertion bugs or fixed waits found.');
  }

  return `${lines.join('\n')}\n`;
}

function parseCategories<T extends string>(
  raw: string | readonly string[],
  allowed: readonly T[],
  flagName: string,
): Set<T> {
  const tokens = (typeof raw === 'string' ? raw.split(',') : raw)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (tokens.length === 0) {
    throw new OptionsError(`${flagName} must list one or more categories (${allowed.join(', ')}).`);
  }
  const unknown = tokens.find((token) => !allowed.includes(token as T));
  if (unknown !== undefined) {
    throw new OptionsError(`${flagName} unknown category "${unknown}". Expected one of: ${allowed.join(', ')}.`);
  }
  return new Set(tokens as T[]);
}

/** Returns the triggered `--fail-on` categories for an `AuditReport`. */
export function evaluateAuditFailOn(
  report: AuditReport,
  failOn: string | readonly string[],
): Exclude<AuditFailCategory, 'any'>[] {
  const selected = parseCategories(failOn, AUDIT_FAIL_CATEGORIES, '--fail-on');
  const checkAll = selected.has('any');
  const counts: Record<Exclude<AuditFailCategory, 'any'>, number> = {
    uncollected: report.findings.uncollectedFiles.length,
    focused: report.findings.focusedTests.length,
    unawaited: report.findings.unawaitedAssertions.length,
    vacuous: report.findings.vacuousAssertions.length,
    ineffective: report.findings.ineffectiveAssertions.length,
    empty: report.findings.emptyTests.length,
    'no-assertions': report.findings.assertionlessTests.length,
    skipped: report.findings.skippedTests.length,
    'skipped-without-reason': report.findings.skippedWithoutReason.length,
    'fixed-waits':
      report.findings.fixedWaits.testCount +
      (report.findings.fixedWaits.sharedHooks.length || Number(report.findings.fixedWaits.totalSharedHookMs > 0)),
    'scan-errors': report.findings.scanErrors.length,
  };
  return (Object.keys(counts) as Exclude<AuditFailCategory, 'any'>[]).filter(
    (category) => (checkAll || selected.has(category)) && counts[category] > 0,
  );
}

/** Checks `--fail-on` categories for a diff, so that a mistake shows before the revisions are scanned. */
export function parseDiffFailOn(failOn: string | readonly string[]): ReadonlySet<DiffFindingCategory> {
  const selected = parseCategories(failOn, [...DIFF_CATEGORIES, 'incomplete', 'any'], '--fail-on');
  if (selected.delete('any')) for (const category of DIFF_CATEGORIES) selected.add(category);
  return selected as Set<DiffFindingCategory>;
}

/** Returns the triggered `--fail-on` categories for an `InventoryDiff` or `WorkspaceDiff`. */
export function evaluateDiffFailOn(
  diff: InventoryDiff | WorkspaceDiff,
  failOn: string | readonly string[],
  options: DiffFindingsOptions = {},
): DiffFindingCategory[] {
  const selected = parseDiffFailOn(failOn);
  const found = new Set(gateFindings(diff, options).map((finding) => finding.category));
  const triggered = DIFF_CATEGORIES.filter((category) => selected.has(category) && found.has(category));
  if (selected.has('incomplete') && incompleteWarnings(diff).length) triggered.push('incomplete');
  return triggered;
}
