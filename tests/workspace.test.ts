import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { run } from '../src/cli.ts';
import {
  discoverRunners,
  filterInventory,
  formatSarif,
  pickTestFields,
  runCommands,
  scanWorkspace,
  type SarifLog,
  type WorkspaceInventory,
} from '../src/index.ts';
import { PLAYWRIGHT_PACKAGE, project, VITEST_PACKAGE } from './project.ts';

function runCli(argv: string[], cwd: string, stdinText?: string) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: string[] = [];
  const err: string[] = [];
  stdout.on('data', (chunk: Buffer) => out.push(chunk.toString('utf8')));
  stderr.on('data', (chunk: Buffer) => err.push(chunk.toString('utf8')));
  const stdin = stdinText === undefined ? undefined : PassThrough.from([Buffer.from(stdinText, 'utf8')]);
  return run(argv, { stdout, stderr, cwd, stdin }).then((code) => ({
    code,
    stdout: out.join(''),
    stderr: err.join(''),
  }));
}

function tradingMonorepo() {
  return project({
    'package.json': JSON.stringify({
      name: 'trading-platform',
      private: true,
      devDependencies: {
        '@playwright/test': '1.63.0',
        vitest: '5.0.5',
      },
    }),
    'packages/shared/pricing.ts': 'export const tickSize = (price: number) => (price >= 1 ? 0.01 : 0.0001);\n',
    'playwright.config.ts': "export default { testDir: './e2e' };\n",
    'vitest.config.ts': "export default { test: { include: ['packages/**/*.test.ts'] } };\n",
    'e2e/orders.spec.ts': [
      "import { test, expect } from '@playwright/test';",
      "import { tickSize } from '../packages/shared/pricing';",
      "test.describe('order ticket', () => {",
      "  test('submits a limit order at tick boundary', async ({ page }) => {",
      '    await page.waitForTimeout(200);',
      '    expect(tickSize(12.5)).toBe(0.01);',
      '  });',
      "  test.skip('blocks short sales during market halt', async () => {});",
      '});',
      '',
    ].join('\n'),
    'packages/pricing/src/ticks.test.ts': [
      "import { describe, expect, it } from 'vitest';",
      "import { tickSize } from '../../shared/pricing';",
      "describe('tick sizing', () => {",
      "  it('uses one-cent ticks at or above one dollar', () => {",
      '    expect(tickSize(10)).toBe(0.01);',
      '  });',
      "  it.only('uses sub-penny ticks below one dollar', () => {",
      '    expect(tickSize(0.5)).toBe(0.0001);',
      '  });',
      '});',
      '',
    ].join('\n'),
  });
}

describe('discoverRunners', () => {
  it('finds every runner declared in manifests, scripts and variant configs in canonical order', () => {
    const root = project({
      'package.json': JSON.stringify({
        devDependencies: { '@effect/vitest': '0.20.0', '@jest/globals': '30.5.0' },
        scripts: { 'test:node': 'node --test test/node/*.test.js' },
      }),
      'e2e/playwright-ct.config.ts': 'export default {};\n',
      'mobile/wdio.local.conf.ts': 'export const config = {};\n',
      'legacy/cypress.json': '{}',
      'classic/jasmine.json': '{}',
    });
    expect(discoverRunners({ root })).toEqual([
      'playwright',
      'vitest',
      'jest',
      'jasmine',
      'cypress',
      'webdriverio',
      'node',
    ]);
  });

  it('respects ignore globs, ignores test files named after configs, and returns [] when no runner is found', () => {
    const root = project({
      'package.json': JSON.stringify({ devDependencies: { ava: '6.4.1' } }),
      'examples/demo/vitest.unit.config.ts': 'export default {};\n',
      'tests/vitest.config.test.ts': '',
      'tests/jest.config.spec.js': '',
      'tests/playwright.config.test.ts': '',
      'tests/wdio.conf.spec.ts': '',
    });
    expect(discoverRunners({ root, ignore: ['examples/**'] })).toEqual([]);
  });

  it('uses process.cwd() when called without options', () => {
    const root = project({ 'package.json': VITEST_PACKAGE });
    const previous = process.cwd();
    process.chdir(root);
    try {
      expect(discoverRunners()).toEqual(['vitest']);
    } finally {
      process.chdir(previous);
    }
  });

  it('rejects invalid options and non-directory roots', () => {
    const root = project({ 'package.json': VITEST_PACKAGE });
    expect(() => discoverRunners(null as never)).toThrow(TypeError);
    expect(() => discoverRunners({ root: '' })).toThrow('options.root must be a non-empty string.');
    expect(() => discoverRunners({ root: path.join(root, 'missing-dir') })).toThrow('options.root must be a directory');
    expect(() => discoverRunners({ root: path.join(root, 'package.json') })).toThrow(
      'options.root must be a directory',
    );
  });
});

describe('scanWorkspace', () => {
  it('scans all discovered runners and integrates with filterInventory, pickTestFields, runCommands and formatSarif', async () => {
    const root = tradingMonorepo();
    const workspace = await scanWorkspace({ root });
    expect(workspace.schemaVersion).toBe(1);
    expect(workspace.frameworks).toEqual(['playwright', 'vitest']);
    expect(workspace.inventories.map((inv) => inv.framework)).toEqual(['playwright', 'vitest']);
    expect(workspace.summary.fileCount).toBe(2);
    expect(workspace.summary.testCount).toBe(4);
    expect(workspace.summary.skipCount).toBe(1);
    expect(workspace.summary.onlyCount).toBe(1);

    const affected = filterInventory(workspace, { related: ['packages/shared/pricing.ts'] });
    expect(affected.summary.fileCount).toBe(2);
    expect(affected.summary.testCount).toBe(3);
    expect(runCommands(affected).map((item) => item.command)).toEqual([
      'npx playwright test e2e/orders.spec.ts --config playwright.config.ts',
      'npx vitest run packages/pricing/src/ticks.test.ts --config vitest.config.ts',
    ]);

    const skipped = filterInventory(workspace, { states: ['skip'] });
    expect(skipped.summary.fileCount).toBe(2);
    expect(skipped.summary.testCount).toBe(1);
    expect(skipped.inventories[0].tests).toHaveLength(1);
    expect(skipped.inventories[1].tests).toHaveLength(0);

    const picked = pickTestFields(skipped, ['fullName', 'state']);
    expect(picked.inventories[0].tests).toEqual([
      {
        id: skipped.inventories[0].tests[0].id,
        fullName: 'order ticket > blocks short sales during market halt',
        state: 'skip',
      },
    ]);
    expect(picked.inventories[1].tests).toEqual([]);

    const sarif = formatSarif(workspace);
    expect(sarif.runs[0].results.map((result) => result.ruleId)).toEqual([
      'test-inventory/fixed-wait',
      'test-inventory/focused-test',
    ]);
  });

  it('reconciles overlapping files across runners without bogus mismatch or duplicate counts', async () => {
    // Vitest's default glob also matches e2e/orders.spec.ts, which Playwright owns.
    // Mocha (with no .mocharc.*) has config: null (rank 1) on src/fees.test.ts while Vitest's config collects it (rank 2).
    const root = project({
      'package.json': JSON.stringify({
        devDependencies: {
          '@playwright/test': '1.63.0',
          vitest: '5.0.5',
          mocha: '12.0.0',
        },
      }),
      'playwright.config.ts': "export default { testDir: './e2e' };\n",
      'vitest.config.ts': 'export default { test: { globals: true } };\n',
      'e2e/orders.spec.ts': [
        "import { test, expect } from '@playwright/test';",
        "test('routes a market order', async () => { expect(1).toBe(1); });",
        '',
      ].join('\n'),
      'src/fees.test.ts':
        "describe('fees', () => {\n  it('calculates maker rebate', () => { expect(1).toBe(1); });\n});\n",
      'src/broken.test.ts': 'const = ;\n',
    });

    const workspace = await scanWorkspace({ root, patterns: ['**/*.{spec,test}.ts'] });
    const [pw, vitest, mocha] = workspace.inventories;

    // Playwright owns e2e/orders.spec.ts; Vitest and Mocha drop it (including framework-mismatch diagnostics).
    expect(pw.tests.map((test) => test.relativeFilePath)).toEqual(['e2e/orders.spec.ts']);
    expect(vitest.files.map((file) => file.relativeFilePath)).not.toContain('e2e/orders.spec.ts');
    expect(vitest.diagnostics.some((d) => d.code === 'framework-mismatch')).toBe(false);
    expect(mocha.files.map((file) => file.relativeFilePath)).not.toContain('e2e/orders.spec.ts');

    // Vitest owns src/fees.test.ts (rank 2 with config) over Mocha (rank 1 without config).
    expect(vitest.tests.map((test) => test.relativeFilePath)).toEqual(['src/fees.test.ts']);
    expect(mocha.tests).toEqual([]);
    expect(mocha.configs).toEqual([]);

    // Unowned parse-error file (bestRank === 0) stays so parse errors are never hidden,
    // and formatSarif(workspace) deduplicates identical scan-error results across runners.
    expect(
      vitest.diagnostics.some((d) => d.relativeFilePath === 'src/broken.test.ts' && d.code === 'parse-error'),
    ).toBe(true);
    const scanErrors = formatSarif(workspace).runs[0].results.filter(
      (result) => result.ruleId === 'test-inventory/scan-error',
    );
    expect(scanErrors).toHaveLength(1);
    expect(workspace.summary.testCount).toBe(2);
    expect(workspace.summary.fileCount).toBe(3);
  });

  it('ranks configless runners that run a file above runners that report file-not-run', async () => {
    const root = project({
      'package.json': JSON.stringify({
        devDependencies: { vitest: '5.0.5' },
        scripts: { 'test:bun': 'bun test' },
      }),
      'vitest.config.ts': "export default { test: { include: ['web/**/*.test.ts'], globals: true } };\n",
      'web/order-book.test.ts': "test('sorts bids descending', () => { expect(1).toBe(1); });\n",
      'cli/args.test.ts': "test('parses venue flag', () => { expect(1).toBe(1); });\n",
    });

    // With explicit patterns, Vitest reports file-not-run (rank 1) on cli/args.test.ts while Bun accepts it (rank 2).
    const workspace = await scanWorkspace({ root, patterns: ['**/*.test.ts'] });
    const [vitest, bun] = workspace.inventories;
    expect(vitest.tests.map((test) => test.relativeFilePath)).toEqual(['web/order-book.test.ts']);
    expect(vitest.diagnostics.some((d) => d.code === 'file-not-run')).toBe(false);
    expect(bun.tests.map((test) => test.relativeFilePath)).toEqual(['cli/args.test.ts']);
    expect(workspace.summary.testCount).toBe(2);
  });

  it('preserves file-not-run rank 1 when no other runner collects it and drops rank 1 when another collects it', async () => {
    const root = project({
      'package.json': JSON.stringify({
        devDependencies: {
          vitest: '5.0.5',
          jest: '30.5.0',
        },
      }),
      'vitest.config.ts': "export default { test: { include: ['src/**/*.test.ts'], globals: true } };\n",
      'jest.config.js': "module.exports = { testMatch: ['**/legacy/**/*.test.ts'] };\n",
      'src/margin.test.ts': "test('checks initial margin', () => { expect(1).toBe(1); });\n",
      'legacy/settlement.test.ts': "test('clears end-of-day trades', () => { expect(1).toBe(1); });\n",
    });

    const workspace = await scanWorkspace({ root, patterns: ['**/*.test.ts'] });
    const [vitest, jest] = workspace.inventories;
    expect(vitest.tests.map((test) => test.relativeFilePath)).toEqual(['src/margin.test.ts']);
    expect(jest.tests.map((test) => test.relativeFilePath)).toEqual(['legacy/settlement.test.ts']);
    expect(vitest.diagnostics.some((d) => d.code === 'file-not-run')).toBe(false);
    expect(jest.diagnostics.some((d) => d.code === 'file-not-run')).toBe(false);
  });

  it('supports explicit frameworks, returns empty inventory when none are detected, and honors AbortSignal', async () => {
    const emptyRoot = project({ 'package.json': JSON.stringify({ name: 'docs-only' }) });
    const empty = await scanWorkspace({ root: emptyRoot });
    expect(empty.frameworks).toEqual([]);
    expect(empty.inventories).toEqual([]);
    expect(empty.summary.testCount).toBe(0);
    expect(runCommands(empty)).toEqual([]);
    expect(formatSarif(empty).runs[0].results).toEqual([]);

    const root = tradingMonorepo();
    const onlyVitest = await scanWorkspace({ root, frameworks: ['vitest', 'vitest'] });
    expect(onlyVitest.frameworks).toEqual(['vitest']);
    expect(onlyVitest.inventories).toHaveLength(1);

    const controller = new AbortController();
    controller.abort(new Error('stopped'));
    await expect(scanWorkspace({ root, signal: controller.signal })).rejects.toThrow('stopped');
  });

  it('validates explicit frameworks and defaults to process.cwd()', async () => {
    const root = project({ 'package.json': PLAYWRIGHT_PACKAGE, 'playwright.config.ts': 'export default {};\n' });
    await expect(scanWorkspace({ root, frameworks: [] })).rejects.toThrow(
      'options.frameworks must be a non-empty array of framework names.',
    );
    await expect(scanWorkspace({ root, frameworks: ['ava' as never] })).rejects.toThrow(TypeError);
    await expect(scanWorkspace({ root, frameworks: 'vitest' as never })).rejects.toThrow(
      'options.frameworks must be a non-empty array of framework names.',
    );

    const previous = process.cwd();
    process.chdir(root);
    try {
      const result = await scanWorkspace();
      expect(result.frameworks).toEqual(['playwright']);
    } finally {
      process.chdir(previous);
    }
  });
});

describe('CLI --all', () => {
  it('writes compact and pretty workspace JSON, JSONL, commands and SARIF', async () => {
    const root = tradingMonorepo();

    const compact = await runCli(['--all'], root);
    expect(compact.code).toBe(0);
    expect(compact.stderr).toBe('');
    const parsed = JSON.parse(compact.stdout) as WorkspaceInventory;
    expect(compact.stdout).toBe(`${JSON.stringify(parsed)}\n`);
    expect(parsed.frameworks).toEqual(['playwright', 'vitest']);
    expect(parsed.summary.testCount).toBe(4);

    const pretty = await runCli(['--all', '--pretty'], root);
    expect(pretty.code).toBe(0);
    expect(pretty.stdout).toBe(`${JSON.stringify(parsed, null, 2)}\n`);

    const commands = await runCli(
      ['--all', '--related', '-', '--format', 'commands'],
      root,
      'packages/shared/pricing.ts\n',
    );
    expect(commands.code).toBe(0);
    expect(commands.stdout).toBe(
      [
        'npx playwright test e2e/orders.spec.ts --config playwright.config.ts',
        'npx vitest run packages/pricing/src/ticks.test.ts --config vitest.config.ts',
        '',
      ].join('\n'),
    );

    const jsonl = await runCli(['--all', '--format', 'jsonl'], root);
    expect(jsonl.code).toBe(0);
    const lines = jsonl.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; framework?: string });
    expect(lines.filter((line) => line.type === 'inventory').map((line) => line.framework)).toEqual([
      'playwright',
      'vitest',
    ]);
    expect(lines.filter((line) => line.type === 'test')).toHaveLength(4);

    const sarif = await runCli(['--all', '--format', 'sarif', '--pretty'], root);
    expect(sarif.code).toBe(0);
    expect((JSON.parse(sarif.stdout) as SarifLog).runs[0].results.map((r) => r.ruleId)).toEqual([
      'test-inventory/fixed-wait',
      'test-inventory/focused-test',
    ]);

    const filtered = await runCli(['--all', '--state', 'skip', '--fields', 'fullName,state'], root);
    expect(filtered.code).toBe(0);
    const filteredParsed = JSON.parse(filtered.stdout) as WorkspaceInventory;
    expect(filteredParsed.summary.testCount).toBe(1);
    expect(Object.keys(filteredParsed.inventories[0].tests[0])).toEqual(['id', 'fullName', 'state']);
  });

  it('handles empty workspaces, unmatched runners and incompatible CLI flags', async () => {
    const emptyRoot = project({ 'package.json': JSON.stringify({ name: 'docs-only' }) });
    const empty = await runCli(['--all', '--pretty'], emptyRoot);
    expect(empty.code).toBe(0);
    expect(empty.stderr).toBe('test-inventory: no supported test runner was detected in the root.\n');
    const emptyParsed = JSON.parse(empty.stdout) as WorkspaceInventory;
    expect(empty.stdout).toBe(`${JSON.stringify(emptyParsed, null, 2)}\n`);
    expect(emptyParsed.inventories).toEqual([]);

    const noMatches = await runCli(['--all', 'missing/**/*.spec.ts'], tradingMonorepo());
    expect(noMatches.code).toBe(0);
    expect(noMatches.stderr).toContain('test-inventory (playwright): no test files match');
    expect(noMatches.stderr).toContain('test-inventory (vitest): no test files match');

    const withFramework = await runCli(['--all', '--framework', 'vitest'], emptyRoot);
    expect(withFramework.code).toBe(2);
    expect(withFramework.stderr).toContain('--all scans every detected runner, so it does not go with --framework.');

    const withVersion = await runCli(['--all', '--framework-version', '5.0.0'], emptyRoot);
    expect(withVersion.code).toBe(2);
    expect(withVersion.stderr).toContain(
      '--all scans every detected runner, so it does not go with --framework-version.',
    );
  });
});
