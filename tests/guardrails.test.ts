import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readConfigGates } from '../src/config-gates.ts';
import { diffTreeGuardrails, findCandidateTestFiles, hasStaticTestCall } from '../src/guardrails.ts';
import { auditWorkspace, scanSource, type GuardrailChange } from '../src/index.ts';
import { workflowTests } from '../src/workflow-configs.ts';
import { project } from './project.ts';

/** An inventory of one test, for the parts of the comparison that only read the two trees. */
const SCAN = scanSource({
  code: "import { test } from 'vitest';\ntest('fills a limit order', () => {});\n",
  relativeFilePath: 'tests/orders.test.ts',
  framework: 'vitest',
});

function changes(before: Record<string, string>, after: Record<string, string>): GuardrailChange[] {
  return diffTreeGuardrails(project(before), project(after), SCAN, SCAN);
}

const messages = (before: Record<string, string>, after: Record<string, string>) =>
  changes(before, after).map((change) => change.message);

describe('coverage thresholds', () => {
  const config = (from: string, to: string, file = 'vitest.config.ts') => messages({ [file]: from }, { [file]: to });
  const vitest = (thresholds: string) => `export default { test: { coverage: { thresholds: ${thresholds} } } };\n`;

  it('compares percentages and uncovered counts only with the same unit', () => {
    const threshold = (value: number) => vitest(`{lines: ${value}}`);
    expect(config(threshold(80), threshold(-5))).toEqual([]);
    expect(config(threshold(-5), threshold(-10))).toEqual([
      'Lowered lines coverage threshold from 5 uncovered to 10 uncovered in vitest.config.ts.',
    ]);
    expect(config(threshold(-10), threshold(-5))).toEqual([]);
  });
  it('compares explicit enabled Bun ratios with text reporting', () => {
    const bun = (threshold: string) => `[test]\ncoverage = true\ncoverageThreshold = ${threshold} # orders\n`;
    const change = (before: string, after: string) => config(before, after, 'bunfig.toml');
    expect(change(bun('0.9'), bun('0.7'))).toEqual([
      'Lowered overall coverage threshold from 90% to 70% in bunfig.toml.',
    ]);
    expect(
      change(bun('{lines=0.9,functions=0.8,statements=1}'), bun('{lines=0.7,functions=0.81,statements=0}')),
    ).toEqual(['Lowered lines coverage threshold from 90% to 70% in bunfig.toml.']);
    for (const after of [
      bun('1'),
      bun('0.7') + 'coverageReporter = ["lcov"]',
      bun('0.7') + 'coverageReporter = "lcov"',
      bun('0.7').replace('true', 'false'),
      '[test]',
      '',
      bun('{'),
      bun('2'),
      bun('"0.5"'),
      bun('0.7').replace('coverageThreshold', 'retry'),
    ])
      expect(change(bun('0.9'), after)).toEqual([]);
    expect(change(bun('0.9'), bun('0.7') + 'coverageReporter = ["lcov","text"]')).toHaveLength(1);
  });

  it('are compared for each glob, so that a higher one elsewhere hides nothing', () => {
    expect(
      config(
        vitest("{ lines: 80, 'src/core/**': { lines: 95, branches: 90 } }"),
        vitest("{ lines: 10, 'src/core/**': { lines: 95, branches: 70 } }"),
      ),
    ).toEqual([
      'Lowered lines coverage threshold from 80% to 10% in vitest.config.ts.',
      'Lowered branches coverage threshold for "src/core/**" from 90% to 70% in vitest.config.ts.',
    ]);
    expect(config(vitest("{ lines: 80, 'src/core/**': { lines: 95 } }"), vitest('{ lines: 95 }'))).toEqual([
      'Removed lines coverage threshold for "src/core/**" (was 95%) in vitest.config.ts.',
    ]);
  });

  it('are read from the code, not from its comments', () => {
    expect(config(vitest('{ lines: 80 } /* goal: lines: 100 */'), vitest('{ lines: 80 }'))).toEqual([]);
    expect(config(vitest('{ lines: 90 }'), vitest('{\n  // lines: 90\n}'))).toEqual([
      'Removed lines coverage threshold (was 90%) in vitest.config.ts.',
    ]);
    const change = changes(
      { 'vitest.config.ts': vitest('{ lines: 90 }') },
      { 'vitest.config.ts': `// lines: 90 was too high\n\n${vitest('{ lines: 60 }')}` },
    );
    expect(change).toMatchObject([{ kind: 'coverage-lowered', lineStart: 3 }]);
  });

  it('are followed through constants, spreads and the short form of 100%', () => {
    const shared =
      'const strict = { lines: 90, branches: 85 };\nconst minimum = 90;\nconst { env } = process;\nfor (const name of []) env[name];\n';
    expect(config(vitest('{ lines: 90, branches: 85 }'), `${shared}${vitest('strict')}`)).toEqual([]);
    expect(
      config(vitest('{ lines: 90, branches: 85 }'), `${shared}${vitest('{ ...strict, lines: minimum }')}`),
    ).toEqual([]);
    expect(
      config(vitest('{ 100: true }'), vitest('{ lines: 100, functions: 100, statements: 100, branches: 99 }')),
    ).toEqual(['Lowered branches coverage threshold from 100% to 99% in vitest.config.ts.']);
    expect(config(vitest("{ '100': true }"), vitest('{ 100: false }'))).toHaveLength(4);
  });

  it('that are computed are not taken for removed ones', () => {
    for (const computed of [
      '{ lines: Number(process.env.MINIMUM) }',
      '{ ...shared }',
      '{ [metric]: 90 }',
      '{ lines: -minimum() }',
      'shared',
      'readThresholds()',
    ]) {
      expect(config(vitest('{ lines: 90 }'), `import { shared } from './shared';\n${vitest(computed)}`)).toEqual([]);
    }
    for (const none of ['undefined', '{ lines: undefined }', '{ lines: null, perFile: true }']) {
      expect(config(vitest('{ lines: 90 }'), vitest(none))).toHaveLength(1);
    }
    // Spread into itself, which never runs, or named after itself.
    expect(config(vitest('{ lines: 90 }'), `const all = { ...all };\n${vitest('all')}`)).toEqual([]);
    expect(config(vitest('{ lines: 90 }'), `const all = all;\n${vitest('all')}`)).toEqual([]);
  });

  it("are read from Jest's and from older Vitest configs", () => {
    const jest = (lines: number) =>
      `module.exports = { coverageThreshold: { global: { lines: ${lines}, branches: -10 }, './src/fees/': { lines: 95 } } };\n`;
    expect(config(jest(80), jest(70), 'jest.config.js')).toEqual([
      'Lowered lines coverage threshold from 80% to 70% in jest.config.js.',
    ]);
    const old = (lines: number) => `export default { test: { coverage: { lines: ${lines}, all: true } } };\n`;
    expect(config(old(80), old(70))).toEqual(['Lowered lines coverage threshold from 80% to 70% in vitest.config.ts.']);
    expect(config(vitest('{ lines: 90 }'), 'export default { test: { coverage: enabled() } };\n')).toHaveLength(1);
  });

  it('of a package.json are those of Jest, c8 and nyc, and nothing else in it', () => {
    const manifest = (value: object) => JSON.stringify(value);
    const lowered = (from: object, to: object) => config(manifest(from), manifest(to), 'package.json');
    expect(
      lowered(
        { description: 'coverage', orders: { coverage: { lines: 90 }, lines: 90 } },
        { description: 'coverage', orders: { coverage: { lines: 10 }, lines: 10 } },
      ),
    ).toEqual([]);
    expect(
      lowered(
        { jest: { coverageThreshold: { global: { lines: 90 } } }, c8: { branches: 80 }, nyc: { functions: 70 } },
        { jest: { coverageThreshold: { global: { lines: 80 } } }, c8: { branches: 70 }, nyc: {} },
      ),
    ).toEqual([
      'Lowered lines coverage threshold from 90% to 80% in package.json.',
      'Lowered branches coverage threshold from 80% to 70% in package.json.',
      'Removed functions coverage threshold (was 70%) in package.json.',
    ]);
    expect(config('{ "jest": {} }', '[]', 'package.json')).toEqual([]);
  });

  it('can be read from no config that does not parse', () => {
    expect(readConfigGates('vitest.config.ts', 'export default {')).toBeNull();
    expect(config(vitest('{ lines: 90 }'), 'export default {')).toEqual([]);
    expect(config('export default {', vitest('{ lines: 90 }'))).toEqual([]);
    expect(readConfigGates('package.json', '')).toBeNull();
  });
});

describe('forbidOnly', () => {
  const FILE = 'playwright.config.ts';
  const config = (from: string, to: string) => messages({ [FILE]: from }, { [FILE]: to });
  const ON = 'export default { forbidOnly: !!process.env.CI };\n';
  const removed = [`Disabled or removed forbidOnly guard in ${FILE}.`];

  it('counts as removed when it is commented out, turned off or gone', () => {
    expect(config(ON, 'export default {\n  // forbidOnly: !!process.env.CI,\n};\n')).toEqual(removed);
    expect(config(ON, 'export default { forbidOnly: false };\n')).toEqual(removed);
    expect(config(ON, 'const strict = false;\nexport default { forbidOnly: strict };\n')).toEqual(removed);
    expect(config(ON, 'export default {};\n')).toEqual(removed);
  });

  it('may be written another way, or have been a comment', () => {
    expect(config(ON, 'const isCI = Boolean(process.env.CI);\nexport default { forbidOnly: isCI };\n')).toEqual([]);
    expect(config('// forbidOnly: true\nexport default {};\n', 'export default {};\n')).toEqual([]);
  });
});

describe('test scripts', () => {
  const manifest = (scripts: Record<string, string>, folder = '') => ({
    [`${folder}package.json`]: JSON.stringify({ scripts }),
  });

  it('may be renamed with the same command, once for each', () => {
    expect(
      messages(manifest({ 'test:e2e': 'playwright test' }), manifest({ 'test:browser': 'playwright test ' })),
    ).toEqual([]);
    expect(
      messages(
        manifest({ 'test:e2e': 'playwright test', 'test:ui': 'playwright test' }),
        manifest({ 'test:browser': 'playwright test' }),
      ),
    ).toHaveLength(1);
    expect(
      messages(manifest({ 'test:e2e': 'playwright test' }), manifest({ 'test:e2e:smoke': 'playwright test smoke' })),
    ).toHaveLength(1);
    // `npm test` runs no other script.
    expect(messages(manifest({ test: 'vitest run' }), manifest({ 'test:unit': 'vitest run' }))).toHaveLength(1);
  });

  it('are found five folders deep', () => {
    const folder = 'apps/desk/web/packages/orders/';
    expect(messages(manifest({ test: 'vitest run' }, folder), manifest({ test: 'true' }, folder))).toHaveLength(1);
    const deeper = `${folder}src/`;
    expect(messages(manifest({ test: 'vitest run' }, deeper), manifest({ test: 'true' }, deeper))).toEqual([]);
  });
});

describe('workflows', () => {
  const FILE = '.github/workflows/ci.yml';
  const job = (...steps: string[]) =>
    `on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n${steps.map((step) => `      - ${step}\n`).join('')}`;
  const TEST = 'run: npm test';
  const UPLOAD = 'uses: actions/upload-artifact@v4';
  const workflow = (from: string, to: string) => messages({ [FILE]: from }, { [FILE]: to });

  it('that ran tests are missed when they are deleted, but not when they are renamed or split', () => {
    const other = { 'README.md': 'The trading desk' };
    expect(messages({ [FILE]: job(TEST) }, other)).toEqual([`Deleted workflow ${FILE}, which ran tests.`]);
    expect(messages({ [FILE]: job('run: npm run lint') }, other)).toEqual([]);
    expect(messages({ [FILE]: job(TEST) }, { '.github/workflows/test.yaml': job(TEST) })).toEqual([]);
    const both = { [FILE]: job(TEST), '.github/workflows/nightly.yml': job(TEST) };
    expect(messages(both, { '.github/workflows/nightly.yml': job(TEST) })).toHaveLength(1);
    expect(
      messages({ [FILE]: job(TEST, 'run: npx playwright test') }, { '.github/workflows/test.yml': job(TEST) }),
    ).toHaveLength(1);
  });

  it('that no longer run tests are found, also when the step is a comment', () => {
    const lost = [`Removed or commented out the steps that run tests in workflow ${FILE}.`];
    expect(workflow(job('run: npm ci', TEST), job('run: npm ci'))).toEqual(lost);
    expect(workflow(job('run: npm ci', TEST), job('run: npm ci', `run: npm ci\n      # - ${TEST}`))).toEqual(lost);
    expect(workflow(job(TEST), job('run: |\n          npm ci\n          # npm test'))).toEqual(lost);
    expect(workflow(job(TEST), job('run: echo skipped # npm test'))).toEqual(lost);
    expect(workflow(job(TEST), job('run: npm run test:unit'))).toEqual([]);
    expect(workflow(job(TEST), job(TEST).replace('push', 'pull_request'))).toEqual([]);
  });

  it('may let any step fail but one that runs tests, and no job', () => {
    const tolerant = [`Added continue-on-error: true in workflow ${FILE}.`];
    const allowed = '\n        continue-on-error: true';
    expect(workflow(job(TEST, UPLOAD), job(TEST, `${UPLOAD}${allowed}`))).toEqual([]);
    expect(workflow(job(TEST, UPLOAD), job(`${TEST}${allowed} # for now`, UPLOAD))).toEqual(tolerant);
    expect(
      workflow(job(TEST), job(TEST).replace('    steps', '    continue-on-error: ${{ true }}\n    steps')),
    ).toEqual(tolerant);
    expect(workflow(job(TEST), job(`${TEST}\n        # continue-on-error: true`))).toEqual([]);
  });

  it('with a step switched off are reported once', () => {
    expect(workflow(job(TEST), job(`${TEST}\n        if: false`))).toEqual([
      `Disabled a job or step with if: false in workflow ${FILE}.`,
    ]);
    expect(workflow(job(TEST), job(TEST).replace('    steps', '    if: ${{ false }}\n    steps'))).toHaveLength(1);
  });

  it.each([
    'npm test',
    'npm t',
    'npm run test:unit -- --shard 1/2',
    'npm --prefix web test',
    'pnpm -r test',
    'pnpm --filter web run e2e',
    'yarn workspace web test',
    'bun test',
    'npx vitest run',
    'CI=1 npx playwright test',
    './node_modules/.bin/jest --ci',
    'node --import tsx --test tests/*.ts',
    'npx nx run-many -t test',
    'make test',
    'cd web && jest',
    '"npm test"',
  ])('run tests with %s', (command) => {
    expect(workflowTests(job(`run: ${command}`)).steps).toHaveLength(1);
  });

  it.each([
    'npm ci',
    'npm install vitest',
    'npx playwright install --with-deps',
    'npm run build',
    'npm run lint; echo test',
    'echo "npm test"',
    'node scripts/release.js',
  ])('do not run tests with %s', (command) => {
    expect(workflowTests(job(`run: ${command}`)).steps).toEqual([]);
  });

  it('run tests with the Cypress action, and with a script the reader takes as it is written', () => {
    expect(workflowTests(job('uses: cypress-io/github-action@v6', UPLOAD)).steps).toHaveLength(1);
    expect(workflowTests(job('run: &unit npm test')).steps).toHaveLength(1);
    expect(workflowTests('')).toEqual({ steps: [], tolerant: 0, disabled: 0 });
  });
});

describe('candidate test files', () => {
  const TEST = "test('fills a limit order', () => {});\n";

  it('are those named as the runners of the project name them', () => {
    const root = project({
      'src/orders.test.ts': TEST,
      'src/fees_test.ts': TEST,
      'src/quotes_spec.ts': TEST,
      'src/limits-test.js': TEST,
      'src/test-margin.js': TEST,
      'src/test-utils.js': 'export const test = base.extend({});\ntest.extend({ desk: [] });\n',
    });
    expect(findCandidateTestFiles(root)).toEqual(['src/orders.test.ts']);
    expect(findCandidateTestFiles(root, [], ['bun'])).toEqual([
      'src/fees_test.ts',
      'src/orders.test.ts',
      'src/quotes_spec.ts',
    ]);
    expect(findCandidateTestFiles(root, ['src/limits*'], ['node', 'vitest'])).toEqual([
      'src/fees_test.ts',
      'src/orders.test.ts',
      'src/test-margin.js',
    ]);
  });

  it('declare a test, which a hook or a fixture is not', () => {
    expect(hasStaticTestCall('desk.test.ts', 'test.beforeEach(() => {});\ntest.extend({});')).toBe(false);
    expect(hasStaticTestCall('desk.test.ts', "test.extend({})('fills', () => {});")).toBe(true);
    expect(hasStaticTestCall('desk.test.ts', "test.skip('fills', () => {});")).toBe(true);
    expect(hasStaticTestCall('desk.test.ts', "test[mode]('fills', () => {});")).toBe(true);
  });

  it('that .gitignore leaves out, or the audit ignores, are not reported', async () => {
    const { git } = await import('./git.ts');
    const root = project({
      'package.json': JSON.stringify({ devDependencies: { vitest: '5.1.1' } }),
      'vitest.config.ts': "export default { test: { include: ['src/**/*.test.ts'] } };\n",
      'src/orders.test.ts': `import { test } from 'vitest';\n${TEST}`,
      '.gitignore': 'generated/\n*.local.test.ts\n',
      'generated/orders.test.ts': TEST,
      'e2e/(desk)/fees.local.test.ts': TEST,
      'e2e/(desk)/fees.test.ts': TEST,
      'legacy/fees.test.ts': TEST,
    });
    const uncollected = async (ignore?: string[], from = root) =>
      (await auditWorkspace({ root: from, ignore })).findings.uncollectedFiles.map((file) => file.relativeFilePath);
    expect(await uncollected()).toHaveLength(4);
    git(root, 'init', '-q');
    expect(await uncollected()).toEqual(['e2e/(desk)/fees.test.ts', 'legacy/fees.test.ts']);
    expect(await uncollected(['legacy/**'])).toEqual(['e2e/(desk)/fees.test.ts']);
    // Someone who audits an ignored folder wants it read.
    expect(await uncollected([], path.join(root, 'generated'))).toEqual(['orders.test.ts']);
  });
});
