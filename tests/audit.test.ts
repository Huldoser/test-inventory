import { describe, expect, it } from 'vitest';
import {
  auditWorkspace,
  diffWorkspace,
  diffFindings,
  formatDiffSarif,
  formatDiffMarkdown,
  buildAuditReport,
  evaluateAuditFailOn,
  formatAuditText,
  formatSarif,
  scanWorkspace,
  type AuditReport,
  type SarifLog,
} from '../src/index.ts';
import { runCli } from './git.ts';
import { project } from './project.ts';

const JEST = JSON.stringify({ devDependencies: { jest: '30.5.0' } });
const WAIT = (ms: number) => `await new Promise((resolve) => setTimeout(resolve, ${ms}));`;
const CHECK = 'expect(fill(order)).toBe(190);';

async function audit(code: string, more: Record<string, string> = {}): Promise<AuditReport> {
  return auditWorkspace({
    root: project({
      'package.json': JEST,
      'jest.config.js': 'module.exports = {};\n',
      'orders.test.js': code,
      ...more,
    }),
  });
}

describe('the time shared hooks wait', () => {
  const shared = async (code: string) => (await audit(code)).findings.fixedWaits.totalSharedHookMs;
  const test = (title: string, wait = '') => `test('${title}', async () => { ${wait} ${CHECK} });\n`;

  it('is counted once for the tests it is shared by, also when none waits itself', async () => {
    const { findings } = await audit(
      `beforeAll(async () => { ${WAIT(500)} });\n${test('fills a buy')}${test('fills a sell')}${test('rejects')}`,
    );
    expect(findings.fixedWaits).toEqual({
      testCount: 0,
      totalPerTestMs: 0,
      totalSharedHookMs: 500,
      tests: [],
      sharedHooks: [expect.objectContaining({ fullName: 'beforeAll', lineStart: 1 })],
    });
    expect(await shared(`beforeAll(async () => { ${WAIT(500)} });\n${test('a', WAIT(20))}${test('b', WAIT(30))}`)).toBe(
      500,
    );
  });

  it('adds what each describe waits to what is around it', async () => {
    const describes = `
beforeAll(async () => { ${WAIT(100)} });
describe('buys', () => {
  afterAll(async () => { ${WAIT(20)} });
  ${test('fills a buy')}
  describe('at a limit', () => {
    beforeAll(async () => { ${WAIT(3)} });
    ${test('fills at the limit')}
    ${test('fills in lots')}
  });
});
describe('sells', () => {
  beforeAll(async () => { ${WAIT(7)} });
  ${test('fills a sell')}
});
describe('later', () => {});
`;
    expect(await shared(`${describes}${test('fills at the open')}`)).toBe(130);
    expect(await shared(`describe('desk', () => { ${describes} ${test('fills at the open')} });`)).toBe(130);
    expect(await shared(describes)).toBe(130);
    const old = await scanWorkspace({
      root: project({ 'package.json': JEST, 'jest.config.js': 'module.exports={}', 'orders.test.js': describes }),
    });
    old.inventories[0].files[0].sharedHookWaits = null;
    expect(buildAuditReport(old).findings.fixedWaits.totalSharedHookMs).toBe(123);
    old.inventories[0].files[0].hooks.beforeAll = 0;
    expect(buildAuditReport(old).findings.fixedWaits.totalSharedHookMs).toBe(230);
    expect(formatSarif(old).runs[0].results).toEqual([]);
    expect(await shared(test('fills'))).toBe(0);
  });

  it('triggers the gate and points at the shared hook', async () => {
    const report = await audit(`beforeAll(async () => { ${WAIT(1500)} });\n${test('fills a buy')}`);
    const text = formatAuditText(report);
    expect(text).toContain('Fixed waits / sleeps (0 tests, 0.0s per-test total, 1.5s in shared hooks):');
    expect(text).not.toContain('No uncollected specs');
    expect(evaluateAuditFailOn(report, 'any')).toEqual(['fixed-waits']);
    expect(formatSarif(report).runs[0].results).toHaveLength(1);
  });

  it('reports each shared increase once across tests and ignores new children and old inventories', async () => {
    const scan = async (ms: string, more = '') =>
      scanWorkspace({
        root: project({
          'package.json': JEST,
          'jest.config.js': 'module.exports={}',
          'orders.test.js': `\nafterAll(async()=>{await new Promise(resolve=>setTimeout(resolve, ${ms}));});\n${test('fills a buy')}${test('cancels a sell')}${more}`,
        }),
      });
    const before = await scan('50');
    const after = await scan('500');
    const diff = diffWorkspace(before, after);
    expect(diffFindings(diff)).toMatchObject([{ category: 'fixed-waits', lineStart: 2, fullName: 'afterAll' }]);
    expect(formatDiffSarif(diff).runs[0].results).toHaveLength(1);
    expect(formatDiffMarkdown(diff)).toContain('afterAll, 500ms');
    expect(formatSarif(after).runs[0].results).toHaveLength(1);
    expect(diffFindings(diffWorkspace(after, await scan('500', test('fills another buy'))))).toEqual([]);
    const dynamic = await scan('delay');
    const noWait = await scan('0');
    expect(diffFindings(diffWorkspace(noWait, dynamic))).toHaveLength(1);
    expect(diffFindings(diffWorkspace(noWait, after))).toHaveLength(1);
    const badFile = structuredClone(noWait);
    Reflect.set(badFile.inventories[0].files, 0, null);
    expect(() => diffWorkspace(badFile, after)).toThrow();
    expect(diffFindings(diffWorkspace(after, dynamic))).toHaveLength(1);
    expect(buildAuditReport(dynamic).findings.fixedWaits.sharedHooks).toMatchObject([{ detail: 'dynamic wait' }]);
    before.inventories[0].files[0].sharedHookWaits = null;
    expect(diffFindings(diffWorkspace(before, after))).toEqual([]);
    expect(buildAuditReport(before).findings.fixedWaits.totalSharedHookMs).toBe(50);
  });
});

describe('an inventory without fixed waits', () => {
  it('is one of a version that did not count them', async () => {
    const root = project({
      'package.json': JEST,
      'jest.config.js': 'module.exports = {};\n',
      'orders.test.js': `test('fills', () => { ${CHECK} });\n`,
    });
    const workspace = await scanWorkspace({ root });
    workspace.inventories[0].files[0].sharedHookWaits = null;
    for (const test of workspace.inventories[0].tests) test.fixedWaits = null;
    expect(buildAuditReport(workspace).findings.fixedWaits.totalSharedHookMs).toBe(0);
  });
});

describe('disabled tests without a reason', () => {
  it('leave out those to be written, and those a comment explains', async () => {
    const { findings } = await audit(`
test.todo('fills a stop order');
// The venue rejects these until March.
test.skip('fills an iceberg order', () => { ${CHECK} });

test.skip('fills a market order', () => { ${CHECK} });
`);
    expect(findings.skippedTests.map((item) => item.fullName)).toEqual([
      'fills a stop order',
      'fills an iceberg order',
      'fills a market order',
    ]);
    expect(findings.skippedWithoutReason.map((item) => item.fullName)).toEqual(['fills a market order']);
  });
});

describe('formatSarif of an audit', () => {
  const FAULTY = `
test.only('fills a buy', () => { expect(true).toBe(true); expect(1).toBe(1); });
test('fills a sell', () => { expect(fill()).resolves.toBe(1); });
test('rejects a short sale', async () => { ${WAIT(50)} try { ${CHECK} } catch {} });
test('opens the desk', () => {});
test('closes the desk', () => { const open = false; });
`;

  it('has every finding, with the test files no runner collects', async () => {
    const report = await audit(FAULTY, {
      'legacy/fees.spec.mts': `test('charges a fee', () => { ${CHECK} });\n`,
      'broken.test.js': 'const = ;\n',
      'jest.config.js': "module.exports = { testMatch: ['**/*.test.js'] };\n",
    });
    const [{ results, tool }] = formatSarif(report).runs;
    expect(results.map((item) => [item.ruleId.split('/')[1], item.level, item.message.text])).toEqual([
      ['uncollected-test-file', 'warning', 'No runner configuration collects this test file: legacy/fees.spec.mts'],
      ['focused-test', 'error', 'Focused test (.only) can drop the rest of the suite: fills a buy'],
      ['vacuous-assertion', 'warning', 'Test has 2 assertions that always pass: fills a buy'],
      ['unawaited-assertion', 'warning', "Test has 1 assertion it doesn't await: fills a sell"],
      ['ineffective-assertion', 'warning', 'Test has 1 assertion that cannot fail it: rejects a short sale'],
      ['fixed-wait', 'note', 'Test has fixed waits (50ms): rejects a short sale'],
      ['empty-test', 'warning', 'Active test has an empty body: opens the desk'],
      ['no-assertions', 'note', 'Active test has no recognized assertions: closes the desk'],
      ['scan-error', 'error', expect.any(String)],
    ]);
    const rules = tool.driver.rules.map((rule) => rule.id);
    expect(results.every((item) => rules.includes(item.ruleId))).toBe(true);
    expect(results[1]).toMatchObject({
      locations: [{ physicalLocation: { artifactLocation: { uri: 'orders.test.js' }, region: { startLine: 2 } } }],
      partialFingerprints: { 'testInventoryId/v1': report.findings.focusedTests[0].id },
    });
  });

  it('is what audit --format sarif prints', async () => {
    const root = project({
      'package.json': JEST,
      'jest.config.js': "module.exports = { testMatch: ['**/src/**/*.test.js'] };\n",
      'src/orders.test.js': `test('fills a buy', () => { ${CHECK} });\n`,
      'legacy/fees.test.js': `test('charges a fee', () => { ${CHECK} });\n`,
      'drafts/fees.test.js': `test('charges a fee', () => { ${CHECK} });\n`,
    });
    const { stdout } = await runCli(['audit', '--format', 'sarif', '--ignore', 'drafts/**'], root);
    expect((JSON.parse(stdout) as SarifLog).runs[0].results.map((item) => item.message.text)).toEqual([
      'No runner configuration collects this test file: legacy/fees.test.js',
    ]);
  });

  it('is empty without findings', () => {
    const empty = { frameworks: [], inventories: [], summary: {}, tool: { version: '0.21.0' } };
    expect(formatSarif(buildAuditReport(empty as never)).runs[0].results).toEqual([]);
  });
});
