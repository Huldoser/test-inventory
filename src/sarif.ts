import type { InventoryDiff, TestChange, WorkspaceDiff } from './diff.ts';
import { unreplacedRemovals, type DiffFindingsOptions } from './diff-findings.ts';
import type {
  AuditReport,
  AuditTestFinding,
  Diagnostic,
  FixedWaits,
  Inventory,
  TestRecord,
  WorkspaceInventory,
} from './types.ts';

/** SARIF 2.1.0 severity level. */
export type SarifLevel = 'error' | 'warning' | 'note';

/** Rule entry inside a SARIF 2.1.0 tool driver. */
export interface SarifRule {
  id: string;
  shortDescription: { text: string };
  defaultConfiguration: { level: SarifLevel };
}

/** Source location inside a SARIF 2.1.0 result. */
export interface SarifLocation {
  physicalLocation: {
    artifactLocation: { uri: string };
    region?: { startLine: number; endLine?: number };
  };
}

/** Finding reported in a SARIF 2.1.0 run. */
export interface SarifResult {
  ruleId: string;
  level: SarifLevel;
  message: { text: string };
  locations: SarifLocation[];
  partialFingerprints?: Record<string, string>;
}

/** SARIF 2.1.0 log object produced by `formatSarif()` and `formatDiffSarif()`. */
export interface SarifLog {
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json';
  version: '2.1.0';
  runs: [
    {
      tool: {
        driver: {
          name: 'test-inventory';
          version: string;
          informationUri: 'https://huldoser.github.io/test-inventory/';
          rules: SarifRule[];
        };
      };
      results: SarifResult[];
    },
  ];
}

const SCAN_RULES: SarifRule[] = [
  {
    id: 'test-inventory/focused-test',
    shortDescription: { text: 'Focused test (.only) can silently drop the rest of the suite.' },
    defaultConfiguration: { level: 'error' },
  },
  {
    id: 'test-inventory/vacuous-assertion',
    shortDescription: { text: 'Test contains an assertion that always passes regardless of runtime behavior.' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'test-inventory/unawaited-assertion',
    shortDescription: { text: 'Test contains an async assertion called without await, return or promise handling.' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'test-inventory/ineffective-assertion',
    shortDescription: {
      text: 'Test contains an assertion that cannot fail it: after a return, in a branch that never runs, or in a try that ignores the error.',
    },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'test-inventory/fixed-wait',
    shortDescription: { text: 'Test uses a fixed wait or sleep call that can slow suites or cause timing flakes.' },
    defaultConfiguration: { level: 'note' },
  },
  {
    id: 'test-inventory/empty-test',
    shortDescription: { text: 'Active test callback has no statements.' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'test-inventory/no-assertions',
    shortDescription: { text: 'Active test callback has no recognized runtime assertions.' },
    defaultConfiguration: { level: 'note' },
  },
  {
    id: 'test-inventory/file-not-run',
    shortDescription: { text: 'Test file is not collected by any runner configuration.' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'test-inventory/uncollected-test-file',
    shortDescription: { text: 'Candidate test file on disk is not collected by any runner configuration.' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'test-inventory/scan-error',
    shortDescription: { text: 'Scanner encountered an error that may hide tests.' },
    defaultConfiguration: { level: 'error' },
  },
];

const DIFF_RULES: SarifRule[] = [
  {
    id: 'test-inventory/diff-newly-focused',
    shortDescription: { text: 'Test was newly marked focused (.only).' },
    defaultConfiguration: { level: 'error' },
  },
  {
    id: 'test-inventory/diff-newly-skipped',
    shortDescription: { text: 'Test became skipped, fixme, todo or unconditionally skipped.' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'test-inventory/diff-removed-test',
    shortDescription: { text: 'Test was removed.' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'test-inventory/diff-assertions-weakened',
    shortDescription: {
      text: 'Test lost assertions, added vacuous assertions or replaced specific assertions with weak ones.',
    },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'test-inventory/diff-added-vacuous-assertion',
    shortDescription: { text: 'Added test contains a vacuous assertion that always passes.' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'test-inventory/diff-unawaited-assertion',
    shortDescription: { text: 'Test added or introduced an unawaited async assertion.' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'test-inventory/diff-ineffective-assertion',
    shortDescription: { text: 'Test added an assertion that cannot fail it.' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'test-inventory/diff-expected-to-fail',
    shortDescription: { text: 'Test was newly marked as expected to fail, so it passes while the code is broken.' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'test-inventory/diff-retries-raised',
    shortDescription: { text: 'Test retries were raised, which can hide a flaky failure.' },
    defaultConfiguration: { level: 'note' },
  },
  {
    id: 'test-inventory/diff-fixed-wait',
    shortDescription: { text: 'Test added or increased a fixed wait or sleep call.' },
    defaultConfiguration: { level: 'note' },
  },
  {
    id: 'test-inventory/diff-added-empty-test',
    shortDescription: { text: 'Added active test callback has no statements.' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'test-inventory/diff-added-no-assertions',
    shortDescription: { text: 'Added active test callback has no recognized runtime assertions.' },
    defaultConfiguration: { level: 'note' },
  },
  {
    id: 'test-inventory/diff-guardrail-weakened',
    shortDescription: {
      text: 'Test file was excluded from collection, or a runner config, test script or CI workflow guardrail was weakened.',
    },
    defaultConfiguration: { level: 'warning' },
  },
];

function testLocation(test: TestRecord): SarifLocation {
  return {
    physicalLocation: {
      artifactLocation: { uri: test.relativeFilePath },
      region: { startLine: test.lineStart, endLine: test.lineEnd },
    },
  };
}

function diagnosticLocation(diagnostic: Diagnostic): SarifLocation {
  return {
    physicalLocation: {
      artifactLocation: { uri: diagnostic.relativeFilePath },
      ...(diagnostic.lineStart !== null ? { region: { startLine: diagnostic.lineStart } } : {}),
    },
  };
}

function isEmptyActiveTest(test: TestRecord): boolean {
  return test.state === 'active' && test.hasEmptyBody && !test.isTypeTest && !test.isBenchmark;
}

function isAssertionlessActiveTest(test: TestRecord): boolean {
  return (
    test.state === 'active' &&
    !test.hasEmptyBody &&
    test.assertionCount === 0 &&
    test.hasAssertionCall === false &&
    !test.isTypeTest &&
    !test.isBenchmark
  );
}

function hasFixedWait(waits: FixedWaits | null): waits is FixedWaits {
  return waits !== null && (waits.perTestMs > 0 || waits.hasNonLiteral);
}

function fixedWaitSummary(waits: FixedWaits): string {
  if (waits.perTestMs > 0 && waits.hasNonLiteral) {
    return `${waits.perTestMs}ms plus non-literal fixed waits`;
  }
  return waits.perTestMs > 0 ? `${waits.perTestMs}ms of fixed waits` : 'non-literal fixed waits';
}

function testResult(ruleId: string, level: SarifLevel, text: string, test: TestRecord): SarifResult {
  return {
    ruleId,
    level,
    message: { text },
    locations: [testLocation(test)],
    partialFingerprints: { 'testInventoryId/v1': test.id },
  };
}

function sarifLog(version: string, rules: SarifRule[], results: SarifResult[]): SarifLog {
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'test-inventory',
            version,
            informationUri: 'https://huldoser.github.io/test-inventory/',
            rules,
          },
        },
        results,
      },
    ],
  };
}

function sharedWaitResult(hook: AuditTestFinding, ruleId: string): SarifResult {
  return {
    ruleId,
    level: 'note',
    message: { text: `Shared ${hook.fullName} wait (${hook.detail})` },
    locations: [
      { physicalLocation: { artifactLocation: { uri: hook.relativeFilePath }, region: { startLine: hook.lineStart } } },
    ],
    partialFingerprints: { 'testInventoryId/v1': hook.id },
  };
}

function scanResultsFor(inventory: Inventory): SarifResult[] {
  const results = inventory.files.flatMap((file) =>
    (file.sharedHookWaits ?? []).map((hook) => sharedWaitResult(hook, 'test-inventory/fixed-wait')),
  );
  for (const test of inventory.tests) {
    if (test.isOnly) {
      results.push(
        testResult(
          'test-inventory/focused-test',
          'error',
          `Focused test (.only) can drop the rest of the suite: ${test.fullName}`,
          test,
        ),
      );
    }
    if (test.vacuousAssertionCount > 0) {
      const noun = test.vacuousAssertionCount === 1 ? 'assertion' : 'assertions';
      results.push(
        testResult(
          'test-inventory/vacuous-assertion',
          'warning',
          `Test has ${test.vacuousAssertionCount} vacuous ${noun} that always pass: ${test.fullName}`,
          test,
        ),
      );
    }
    if (test.unawaitedAssertionCount > 0) {
      const noun = test.unawaitedAssertionCount === 1 ? 'assertion' : 'assertions';
      results.push(
        testResult(
          'test-inventory/unawaited-assertion',
          'warning',
          `Test has ${test.unawaitedAssertionCount} unawaited async ${noun}: ${test.fullName}`,
          test,
        ),
      );
    }
    if (test.ineffectiveAssertionCount > 0) {
      const noun = test.ineffectiveAssertionCount === 1 ? 'assertion' : 'assertions';
      results.push(
        testResult(
          'test-inventory/ineffective-assertion',
          'warning',
          `Test has ${test.ineffectiveAssertionCount} ${noun} that cannot fail it: ${test.fullName}`,
          test,
        ),
      );
    }
    if (hasFixedWait(test.fixedWaits)) {
      results.push(
        testResult(
          'test-inventory/fixed-wait',
          'note',
          `Test has ${fixedWaitSummary(test.fixedWaits)}: ${test.fullName}`,
          test,
        ),
      );
    }
    if (isEmptyActiveTest(test)) {
      results.push(
        testResult('test-inventory/empty-test', 'warning', `Active test has an empty body: ${test.fullName}`, test),
      );
    } else if (isAssertionlessActiveTest(test)) {
      results.push(
        testResult(
          'test-inventory/no-assertions',
          'note',
          `Active test has no recognized assertions: ${test.fullName}`,
          test,
        ),
      );
    }
  }
  for (const diagnostic of inventory.diagnostics) {
    if (diagnostic.code === 'file-not-run') {
      results.push({
        ruleId: 'test-inventory/file-not-run',
        level: 'warning',
        message: { text: diagnostic.message },
        locations: [diagnosticLocation(diagnostic)],
      });
    } else if (diagnostic.level === 'error') {
      results.push({
        ruleId: 'test-inventory/scan-error',
        level: 'error',
        message: { text: diagnostic.message },
        locations: [diagnosticLocation(diagnostic)],
      });
    }
  }
  return results;
}

function auditResultsFor({ findings }: AuditReport): SarifResult[] {
  const resultsOf = (
    rule: string,
    level: SarifLevel,
    items: readonly AuditTestFinding[],
    textOf: (count: string, detail: string | null) => string,
  ) =>
    items.map((item): SarifResult => {
      // The detail of an assertion finding starts with how many there are.
      const count = Number.parseInt(item.detail ?? '', 10);
      const text = `${textOf(`${count} ${count === 1 ? 'assertion' : 'assertions'}`, item.detail)}: ${item.fullName}`;
      const { relativeFilePath: uri, lineStart: startLine } = item;
      return {
        ruleId: `test-inventory/${rule}`,
        level,
        message: { text },
        locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine } } }],
        partialFingerprints: { 'testInventoryId/v1': item.id },
      };
    });
  return [
    ...findings.uncollectedFiles.map(({ relativeFilePath: uri }): SarifResult => ({
      ruleId: 'test-inventory/uncollected-test-file',
      level: 'warning',
      message: { text: `No runner configuration collects this test file: ${uri}` },
      locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: 1 } } }],
    })),
    ...resultsOf(
      'focused-test',
      'error',
      findings.focusedTests,
      () => 'Focused test (.only) can drop the rest of the suite',
    ),
    ...resultsOf(
      'vacuous-assertion',
      'warning',
      findings.vacuousAssertions,
      (count) => `Test has ${count} that always pass`,
    ),
    ...resultsOf(
      'unawaited-assertion',
      'warning',
      findings.unawaitedAssertions,
      (count) => `Test has ${count} it doesn't await`,
    ),
    ...resultsOf(
      'ineffective-assertion',
      'warning',
      findings.ineffectiveAssertions,
      (count) => `Test has ${count} that cannot fail it`,
    ),
    ...findings.fixedWaits.sharedHooks.map((hook) => sharedWaitResult(hook, 'test-inventory/fixed-wait')),
    ...resultsOf(
      'fixed-wait',
      'note',
      findings.fixedWaits.tests,
      (_, detail) => `Test has fixed waits (${detail as string})`,
    ),
    ...resultsOf('empty-test', 'warning', findings.emptyTests, () => 'Active test has an empty body'),
    ...resultsOf(
      'no-assertions',
      'note',
      findings.assertionlessTests,
      () => 'Active test has no recognized assertions',
    ),
    ...findings.scanErrors.map((diagnostic): SarifResult => ({
      ruleId: 'test-inventory/scan-error',
      level: 'error',
      message: { text: diagnostic.message },
      locations: [diagnosticLocation(diagnostic)],
    })),
  ];
}

/**
 * Formats static test quality findings and scan errors from an inventory, a workspace inventory or an audit report as a
 * SARIF 2.1.0 log. Only a report has the test files on disk that no runner collects.
 */
export function formatSarif(input: Inventory | WorkspaceInventory | AuditReport): SarifLog {
  if ('findings' in input) {
    return sarifLog(input.tool.version, SCAN_RULES, auditResultsFor(input));
  }
  if ('inventories' in input) {
    const seen = new Set<string>();
    const results: SarifResult[] = [];
    for (const item of input.inventories) {
      for (const result of scanResultsFor(item)) {
        const key = JSON.stringify(result);
        if (!seen.has(key)) {
          seen.add(key);
          results.push(result);
        }
      }
    }
    return sarifLog(input.tool.version, SCAN_RULES, results);
  }
  return sarifLog(input.tool.version, SCAN_RULES, scanResultsFor(input));
}

function diffResultsFor(
  change: TestChange,
  hashesComparable: boolean,
  unreplaced: ReadonlySet<TestRecord>,
): SarifResult[] {
  const out: SarifResult[] = [];
  if (change.kinds.includes('removed')) {
    const test = change.before as TestRecord;
    if (unreplaced.has(test)) {
      out.push(testResult('test-inventory/diff-removed-test', 'warning', `Removed test: ${test.fullName}`, test));
    }
    return out;
  }
  const after = change.after as TestRecord;
  if (change.kinds.includes('added')) {
    if (after.isOnly) {
      out.push(
        testResult(
          'test-inventory/diff-newly-focused',
          'error',
          `Added focused test (.only): ${after.fullName}`,
          after,
        ),
      );
    }
    if (after.vacuousAssertionCount > 0) {
      const noun = after.vacuousAssertionCount === 1 ? 'assertion' : 'assertions';
      out.push(
        testResult(
          'test-inventory/diff-added-vacuous-assertion',
          'warning',
          `Added test has ${after.vacuousAssertionCount} vacuous ${noun}: ${after.fullName}`,
          after,
        ),
      );
    }
    if (after.unawaitedAssertionCount > 0) {
      const noun = after.unawaitedAssertionCount === 1 ? 'assertion' : 'assertions';
      out.push(
        testResult(
          'test-inventory/diff-unawaited-assertion',
          'warning',
          `Added test has ${after.unawaitedAssertionCount} unawaited async ${noun}: ${after.fullName}`,
          after,
        ),
      );
    }
    if (after.ineffectiveAssertionCount > 0) {
      const noun = after.ineffectiveAssertionCount === 1 ? 'assertion' : 'assertions';
      out.push(
        testResult(
          'test-inventory/diff-ineffective-assertion',
          'warning',
          `Added test has ${after.ineffectiveAssertionCount} ${noun} that cannot fail it: ${after.fullName}`,
          after,
        ),
      );
    }
    if (hasFixedWait(after.fixedWaits)) {
      out.push(
        testResult(
          'test-inventory/diff-fixed-wait',
          'note',
          `Added test has ${fixedWaitSummary(after.fixedWaits)}: ${after.fullName}`,
          after,
        ),
      );
    }
    if (isEmptyActiveTest(after)) {
      out.push(
        testResult(
          'test-inventory/diff-added-empty-test',
          'warning',
          `Added active test has an empty body: ${after.fullName}`,
          after,
        ),
      );
    } else if (isAssertionlessActiveTest(after)) {
      out.push(
        testResult(
          'test-inventory/diff-added-no-assertions',
          'note',
          `Added active test has no recognized assertions: ${after.fullName}`,
          after,
        ),
      );
    }
    return out;
  }
  const before = change.before as TestRecord;
  if (!before.isOnly && after.isOnly) {
    out.push(
      testResult(
        'test-inventory/diff-newly-focused',
        'error',
        `Test was newly marked focused (.only): ${after.fullName}`,
        after,
      ),
    );
  }
  if (change.kinds.includes('newlySkipped')) {
    const reason = after.reason ? ` (${after.reason})` : '';
    out.push(
      testResult(
        'test-inventory/diff-newly-skipped',
        'warning',
        `Test became ${after.state}: ${after.fullName}${reason}`,
        after,
      ),
    );
  }
  if (change.kinds.includes('assertionsWeakened')) {
    out.push(
      testResult(
        'test-inventory/diff-assertions-weakened',
        'warning',
        `Test assertions were weakened (${before.assertionCount} -> ${after.assertionCount}, weak ${before.weakAssertionCount} -> ${after.weakAssertionCount}, vacuous ${before.vacuousAssertionCount} -> ${after.vacuousAssertionCount}): ${after.fullName}`,
        after,
      ),
    );
  }
  if (hashesComparable && after.unawaitedAssertionCount > before.unawaitedAssertionCount) {
    out.push(
      testResult(
        'test-inventory/diff-unawaited-assertion',
        'warning',
        `Test introduced unawaited async assertions (${before.unawaitedAssertionCount} -> ${after.unawaitedAssertionCount}): ${after.fullName}`,
        after,
      ),
    );
  }
  if (hashesComparable && after.ineffectiveAssertionCount > before.ineffectiveAssertionCount) {
    out.push(
      testResult(
        'test-inventory/diff-ineffective-assertion',
        'warning',
        `Test has more assertions that cannot fail it (${before.ineffectiveAssertionCount} -> ${after.ineffectiveAssertionCount}): ${after.fullName}`,
        after,
      ),
    );
  }
  if (after.state === 'expectedToFail' && before.state !== after.state) {
    out.push(
      testResult(
        'test-inventory/diff-expected-to-fail',
        'warning',
        `Test is now expected to fail: ${after.fullName}`,
        after,
      ),
    );
  }
  if (before.retriesConfigText === null && (after.retries ?? 0) > (before.retries ?? 0)) {
    out.push(
      testResult(
        'test-inventory/diff-retries-raised',
        'note',
        `Test retries were raised (${before.retries ?? 0} -> ${after.retries}): ${after.fullName}`,
        after,
      ),
    );
  }
  if (
    hashesComparable &&
    before.fixedWaits !== null &&
    after.fixedWaits !== null &&
    (after.fixedWaits.perTestMs > before.fixedWaits.perTestMs ||
      (after.fixedWaits.hasNonLiteral && !before.fixedWaits.hasNonLiteral))
  ) {
    out.push(
      testResult(
        'test-inventory/diff-fixed-wait',
        'note',
        `Test added or increased fixed waits (${fixedWaitSummary(after.fixedWaits)}): ${after.fullName}`,
        after,
      ),
    );
  }
  return out;
}

/**
 * Formats test regressions from an inventory or workspace diff as a SARIF 2.1.0 log. As in `diffFindings()`, a removed
 * test is left out when another replaced it, or when the code it tested is among `deletedFiles`.
 */
export function formatDiffSarif(diff: InventoryDiff | WorkspaceDiff, options: DiffFindingsOptions = {}): SarifLog {
  const deleted = new Set(options.deletedFiles);
  const excluded = new Set(
    diff.guardrails.filter((item) => item.kind === 'file-excluded').map((item) => item.relativeFilePath),
  );
  const forInventoryDiff = (entry: InventoryDiff) => {
    const unreplaced = unreplacedRemovals(entry, deleted);
    return [
      ...entry.sharedHookWaits.map((hook) => sharedWaitResult(hook, 'test-inventory/diff-fixed-wait')),
      ...entry.changes.flatMap((change) =>
        change.after === null && excluded.has(change.before.relativeFilePath)
          ? []
          : diffResultsFor(change, entry.hashesComparable, unreplaced),
      ),
    ];
  };
  const testResults = 'diffs' in diff ? diff.diffs.flatMap(forInventoryDiff) : forInventoryDiff(diff);
  const guardrailResults: SarifResult[] = diff.guardrails.map((item) => ({
    ruleId: 'test-inventory/diff-guardrail-weakened',
    level: 'warning',
    message: { text: `[${item.kind}] ${item.message}` },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: item.relativeFilePath },
          ...(item.lineStart !== null ? { region: { startLine: item.lineStart } } : {}),
        },
      },
    ],
  }));
  return sarifLog(diff.tool.version, DIFF_RULES, [...testResults, ...guardrailResults]);
}
