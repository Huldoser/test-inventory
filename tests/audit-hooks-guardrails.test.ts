import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../src/cli.ts';
import {
  auditWorkspace,
  buildAuditReport,
  DEFAULT_HOOK_FAIL_ON,
  diffGit,
  diffInventories,
  diffWorkspace,
  diffWorkspaceGit,
  evaluateAuditFailOn,
  evaluateDiffFailOn,
  filterInventory,
  formatAuditText,
  formatDiffMarkdown,
  formatDiffSarif,
  initHooks,
  runCommands,
  scan,
  scanSource,
  scanWorkspace,
  type AuditReport,
  type SarifLog,
} from '../src/index.ts';
import { diffTreeGuardrails, findCandidateTestFiles, hasStaticTestCall } from '../src/guardrails.ts';
import { moduleResolver } from '../src/resolve.ts';
import { project } from './project.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'ti-pre10-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Trading Bot',
      GIT_AUTHOR_EMAIL: 'bot@trading.example',
      GIT_COMMITTER_NAME: 'Trading Bot',
      GIT_COMMITTER_EMAIL: 'bot@trading.example',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  }).trim();
}

async function runCli(
  argv: string[],
  cwd: string,
  stdinText?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const capture = (which: 'out' | 'err') =>
    new Writable({
      write(chunk, _enc, cb) {
        if (which === 'out') stdout += String(chunk);
        else stderr += String(chunk);
        cb();
      },
    });
  const stdin = stdinText === undefined ? undefined : PassThrough.from([Buffer.from(stdinText, 'utf8')]);
  const code = await run(argv, { stdout: capture('out'), stderr: capture('err'), cwd, stdin });
  return { code, stdout, stderr };
}

describe('monorepo configs, LRU module cache, tsconfig extends and adapter testPackages', () => {
  it('discovers sub-package Jest configs and node:test scripts without sweeping sibling Vitest packages', async () => {
    const root = project({
      'package.json': JSON.stringify({
        name: 'trading-monorepo',
        private: true,
        workspaces: ['packages/*'],
        scripts: { test: 'turbo run test' },
        devDependencies: { vitest: '5.0.5', jest: '30.5.2' },
      }),
      'packages/settlement/package.json': JSON.stringify({
        name: '@trading/settlement',
        scripts: { test: 'jest' },
      }),
      'packages/settlement/jest.config.js':
        "module.exports = { testMatch: ['**/__tests__/**/*.settlement.js'], testTimeout: 15000 };\n",
      'packages/settlement/__tests__/netting.settlement.js':
        "test('nets multilateral cash legs', () => { expect(1).toBe(1); });\n",
      'packages/cli/package.json': JSON.stringify({
        name: '@trading/cli',
        scripts: { test: 'node --test test/*.test.mjs' },
      }),
      'packages/cli/test/orders-cli.test.mjs':
        "import test from 'node:test';\ntest('submits order from CLI', () => {});\n",
      'packages/web/vitest.config.ts': "export default { test: { include: ['src/**/*.test.ts'], globals: true } };\n",
      'packages/web/src/blotter.test.ts': "test('sorts open orders by timestamp', () => { expect(1).toBe(1); });\n",
      'packages/web/test/helpers.ts': 'export const sampleOrder = { symbol: "AAPL", qty: 100 };\n',
    });

    const workspace = await scanWorkspace({ root });
    expect(workspace.frameworks).toEqual(['vitest', 'jest', 'node']);
    const byFramework = Object.fromEntries(workspace.inventories.map((inv) => [inv.framework, inv]));
    expect(byFramework.jest.configs.map((c) => c.relativeFilePath)).toEqual(['packages/settlement/jest.config.js']);
    expect(byFramework.jest.tests[0].timeout).toBe(15000);
    expect(byFramework.jest.files.map((f) => f.relativeFilePath)).toEqual([
      'packages/settlement/__tests__/netting.settlement.js',
    ]);
    expect(byFramework.node.files.map((f) => f.relativeFilePath)).toEqual(['packages/cli/test/orders-cli.test.mjs']);
    expect(byFramework.vitest.files.map((f) => f.relativeFilePath)).toEqual(['packages/web/src/blotter.test.ts']);

    // Deterministic tie-breaking when two runners tie on rank for the same global-style test file.
    const tiedRoot = project({
      'package.json': JSON.stringify({ devDependencies: { mocha: '12.0.0', jasmine: '5.13.0' } }),
      'shared/spread.spec.js': "describe('spread', () => { it('computes mid price', () => {}); });\n",
    });
    const tied = await scanWorkspace({ root: tiedRoot, patterns: ['shared/*.spec.js'] });
    expect(tied.summary.testCount).toBe(1);
  });

  it('evicts oldest entries in moduleResolver LRU cache and follows extended tsconfigs for vitest/globals', async () => {
    const root = project({
      'package.json': JSON.stringify({ devDependencies: { vitest: '5.0.5' } }),
      'tsconfig.base.json': '// Base compiler settings\n{ "compilerOptions": { "types": ["vitest/globals"] } }\n',
      'tsconfig.loop-a.json': '{ "extends": "./tsconfig.loop-b" }\n',
      'tsconfig.loop-b.json': '{ "extends": ["./tsconfig.loop-a.json", "@external/tsconfig", 123] }\n',
      'tsconfig.bad.json': 'not valid json',
      'packages/orders/tsconfig.json': '{ "extends": "../../tsconfig.base" }\n',
      'packages/orders/vitest.config.ts': "export default { test: { include: ['**/*.test.ts'] } };\n",
      'packages/orders/fill.test.ts': "describe('fills', () => { it('matches resting ask', () => {}); });\n",
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
    });

    const inv = await scan({ root, framework: 'vitest' });
    expect(inv.diagnostics.filter((d) => d.code === 'globals-not-enabled')).toEqual([]);

    const loopInv = await scan({
      root: project({
        'package.json': JSON.stringify({ devDependencies: { vitest: '5.0.5' } }),
        'tsconfig.a.json': '{ "extends": "./tsconfig.b" }\n',
        'tsconfig.b.json': '{ "extends": ["./tsconfig.a.json", "@org/base", 42] }\n',
        'tsconfig.broken.json': '{ broken',
        'vitest.config.ts': 'export default {};\n',
        'orders.test.ts': "test('checks margin', () => {});\n",
      }),
      framework: 'vitest',
    });
    expect(loopInv.diagnostics.some((d) => d.code === 'globals-not-enabled')).toBe(true);

    const resolveFrom = moduleResolver(root, 2)(path.join(root, 'packages/orders/fill.test.ts'));
    expect('code' in resolveFrom('../../src/a.ts')).toBe(true);
    expect('code' in resolveFrom('../../src/a.ts')).toBe(true); // refresh LRU hit
    expect('code' in resolveFrom('../../src/b.ts')).toBe(true);
    expect('code' in resolveFrom('../../src/c.ts')).toBe(true); // evicts oldest
    expect('code' in resolveFrom('../../src/b.ts')).toBe(true);
  });

  it('forwards testPackages to Cypress, Jasmine and WebdriverIO-Jasmine adapters', async () => {
    const cyInv = scanSource({
      code: "import { it } from '@trading/cypress-kit';\nit('places stop-limit order', () => {});\n",
      relativeFilePath: 'cypress/e2e/orders.cy.ts',
      framework: 'cypress',
      testPackages: ['@trading/cypress-kit'],
    });
    expect(cyInv.tests).toHaveLength(1);

    const jasInv = scanSource({
      code: "import { it } from '@trading/jasmine-kit';\nit('calculates portfolio VaR', () => {});\n",
      relativeFilePath: 'spec/var.spec.ts',
      framework: 'jasmine',
      testPackages: ['@trading/jasmine-kit'],
    });
    expect(jasInv.tests).toHaveLength(1);

    const wdioRoot = project({
      'package.json': JSON.stringify({ devDependencies: { '@wdio/cli': '9.20.0' } }),
      'wdio.conf.ts': "export const config = { framework: 'jasmine', specs: ['./specs/**/*.ts'] };\n",
      'specs/blotter.ts': "import { it } from '@trading/wdio-jasmine';\nit('streams fills', () => {});\n",
    });
    const wdioInv = await scan({
      root: wdioRoot,
      framework: 'webdriverio',
      testPackages: ['@trading/wdio-jasmine'],
    });
    expect(wdioInv.tests).toHaveLength(1);
  });
});

describe('assertion quality, Chai getters, helper tracing, runCommands and diff epochs', () => {
  it('handles fixture { expect }, uncalled inner functions, bare expect(), Chai property getters, Cypress weak chainers and helper assertions', () => {
    const fixtureExpect = scanSource({
      code: `
        import { test } from 'vitest';
        test.concurrent('validates concurrent quote stream', ({ expect }) => {
          function unusedHelper() {
            expect(1).toBe(1);
          }
          expect(quote.bid).toBe(187.5);
        });
      `,
      relativeFilePath: 'tests/quotes.test.ts',
      framework: 'vitest',
    });
    expect(fixtureExpect.tests[0].hasAssertionCall).toBe(true);
    expect(fixtureExpect.tests[0].assertionCount).toBe(1);

    const uncalledOnly = scanSource({
      code: `
        import { expect, test } from 'vitest';
        test('declares helper without calling it', () => {
          function checkLater() {
            expect(1).toBe(1);
          }
        });
      `,
      relativeFilePath: 'tests/quotes.test.ts',
      framework: 'vitest',
    });
    expect(uncalledOnly.tests[0].hasAssertionCall).toBe(false);
    expect(uncalledOnly.tests[0].assertionCount).toBe(0);

    const chaiAndBare = scanSource({
      code: `
        import { expect, test } from 'vitest';
        test('classifies Chai BDD properties and bare expect statements', async () => {
          const order = { id: 'ORD-9', qty: 5 };
          expect(order);
          await expect(order);
          void expect(order);
          expect(true).to.be.true;
          expect(false).to.be.false;
          expect(null).to.be.null;
          expect(undefined).to.be.undefined;
          expect(NaN).to.be.NaN;
          expect(1).to.be.ok;
          expect('ORD-9').to.exist;
          expect('ORD-9').to.be.defined;
          expect(false).to.not.be.true;
          expect(order.id).to.exist;
          expect(order.id).to.be.ok;
          expect(order.id).to.be.defined;
          expect(order.id).to.not.be.null;
          expect(order.id).to.not.be.undefined;
          expect(order.qty).to.not.be.NaN;
          expect(order.id).to.be.true;
          expect(order).unknownProp.true;
          other(order).to.be.true;
          await expect(Promise.resolve(true)).resolves.to.be.true;
        });
      `,
      relativeFilePath: 'tests/chai.test.ts',
      framework: 'vitest',
    });
    expect(chaiAndBare.tests[0].vacuousAssertionCount).toBe(12);
    expect(chaiAndBare.tests[0].weakAssertionCount).toBe(6);

    const cypressWeak = scanSource({
      code: `
        it('checks order row presence', () => {
          cy.get('.order-row').should('exist').and('be.ok');
        });
      `,
      relativeFilePath: 'cypress/e2e/orders.cy.ts',
      framework: 'cypress',
    });
    expect(cypressWeak.tests[0].assertionCount).toBe(2);
    expect(cypressWeak.tests[0].weakAssertionCount).toBe(2);

    const pwForEach = scanSource({
      code: `
        import { expect, test } from '@playwright/test';
        function assertRowsVisible(rows: any[]) {
          function ignoredNested() { expect(1).toBe(1); }
          rows.forEach((row) => expect(row).toBeVisible());
          expect(rows.length).to.exist;
          expect(rows[0]).toBeHidden();
          assertRowsVisible(rows); // recursive call guarded
        }
        test('checks blotter rows directly and via helper', async ({ page }) => {
          const rows = [page.locator('.r1')];
          rows.forEach((row) => expect(row).toBeVisible());
        });
        test('delegates blotter checks to local helper', async ({ page }) => {
          assertRowsVisible([page.locator('.r1')]);
        });
      `,
      relativeFilePath: 'tests/blotter.spec.ts',
      framework: 'playwright',
    });
    expect(pwForEach.tests[0].unawaitedAssertionCount).toBe(1);
    expect(pwForEach.tests[1].hasAssertionCall).toBe(true);
    expect(pwForEach.tests[1].assertionCount).toBe(3);
    expect(pwForEach.tests[1].weakAssertionCount).toBe(1);
    expect(pwForEach.tests[1].unawaitedAssertionCount).toBe(2);
  });

  it('flags 50%+ assertion drops and newly unawaited assertions, and compares hashes across compatible 0.18+ versions', () => {
    const before = scanSource({
      code: `
        import { expect, test } from '@playwright/test';
        test('drops four of five assertions', () => {
          expect(order.symbol).toBe('AAPL');
          expect(order.side).toBe('buy');
          expect(order.qty).toBe(100);
          expect(order.price).toBe(187.5);
          expect(order.venue).toBe('NASDAQ');
        });
        test('removes await from locator assertion', async ({ page }) => {
          await expect(page.locator('.fill')).toHaveText('Filled');
        });
      `,
      relativeFilePath: 'tests/orders.spec.ts',
      framework: 'playwright',
    });
    const after = scanSource({
      code: `
        import { expect, test } from '@playwright/test';
        test('drops four of five assertions', () => {
          expect(order.symbol).toBe('AAPL');
        });
        test('removes await from locator assertion', async ({ page }) => {
          expect(page.locator('.fill')).toHaveText('Filled');
        });
      `,
      relativeFilePath: 'tests/orders.spec.ts',
      framework: 'playwright',
    });
    before.tool.version = '0.18.0';
    after.tool.version = '0.19.0';

    const diff = diffInventories(before, after);
    expect(diff.hashesComparable).toBe(true);
    expect(diff.summary.assertionsWeakened).toBe(2);
  });

  it('escapes Playwright regex route paths, formats pnpm/yarn/bun launchers, and supports strictRelated & jest.mock', async () => {
    const pwRoute = scanSource({
      code: "import { test } from '@playwright/test';\ntest('loads dynamic order route', async () => {});\n",
      relativeFilePath: 'tests/(trading)/orders/[orderId]/+page.spec.ts',
      framework: 'playwright',
    });
    expect(runCommands(pwRoute)[0].command).toBe(
      "npx playwright test 'tests/\\(trading\\)/orders/\\[orderId\\]/\\+page.spec.ts'",
    );
    expect(runCommands(pwRoute, { packageManager: 'pnpm' })[0].command).toContain('pnpm exec playwright test');
    expect(runCommands(pwRoute, { packageManager: 'yarn' })[0].command).toContain('yarn playwright test');
    expect(runCommands(pwRoute, { packageManager: 'bun' })[0].command).toContain('bunx playwright test');
    expect(runCommands(pwRoute, {})[0].command).toContain('npx playwright test');
    expect(() => runCommands(pwRoute, { packageManager: 'deno' as never })).toThrow(/options\.packageManager/);

    const wdioNoConfig = scanSource({
      code: "describe('orders', () => { it('submits ticket', () => {}); });\n",
      relativeFilePath: 'specs/ticket.e2e.ts',
      framework: 'webdriverio',
    });
    expect(runCommands(wdioNoConfig, { packageManager: 'pnpm' })[0].caveat).toContain(
      'pnpm exec wdio run wdio.conf.ts',
    );

    // strictRelated omits unfollowed dependency fallbacks; jest.mock and route import.meta.glob are followed.
    const mockRoot = project({
      'package.json': JSON.stringify({ devDependencies: { jest: '30.5.2' } }),
      'jest.config.js': 'module.exports = {};\n',
      'src/broker.ts': 'export const sendOrder = () => "sent";\n',
      'src/pricing.ts': 'export const fee = () => 1.25;\n',
      'tests/mocked.test.ts':
        "jest.mock('../src/broker');\ntest('mocks broker transport', () => { expect(1).toBe(1); });\n",
      'tests/dynamic.test.ts': "test('loads dynamic plugin', async () => { await import(process.env.PLUGIN!); });\n",
    });
    const jestInv = await scan({ root: mockRoot, framework: 'jest' });
    const mockedTest = jestInv.tests.find((t) => t.title === 'mocks broker transport');
    expect(mockedTest?.dependencies).toContain('src/broker.ts');

    const loose = filterInventory(jestInv, { related: ['src/pricing.ts'] });
    expect(loose.tests.map((t) => t.title)).toEqual(['loads dynamic plugin']);
    const strict = filterInventory(jestInv, { related: ['src/pricing.ts'], strictRelated: true });
    expect(strict.tests).toEqual([]);
  });
});

describe('diffGit symmetry, large blob streaming, and config/script/workflow guardrail diffing', () => {
  it('handles monorepo subroots, node_modules tsconfig extends, large blobs, binary skipping, .gitignore and all 5 guardrail kinds', async () => {
    const repo = makeTempDir();
    git(['init', '-b', 'main'], repo);

    // Install a local node_modules shared tsconfig package (gitignored, as in real projects).
    writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\ndist/\n');
    mkdirSync(path.join(repo, 'node_modules/@trading/tsconfig'), { recursive: true });
    writeFileSync(
      path.join(repo, 'node_modules/@trading/tsconfig/base.json'),
      JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@shared/*': ['packages/shared/*'] } } }),
    );

    writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({
        name: 'trading-suite',
        private: true,
        workspaces: ['packages/*'],
        scripts: {
          test: 'vitest run --config packages/web/vitest.config.ts --forbid-only',
          'test:unit': 'vitest run --config packages/web/vitest.config.ts',
          'test:e2e': 'playwright test',
          'test:smoke': 'vitest run --config packages/web/vitest.config.ts',
        },
        devDependencies: { vitest: '5.0.5', '@playwright/test': '1.65.0' },
      }),
    );
    writeFileSync(path.join(repo, 'tsconfig.json'), JSON.stringify({ extends: '@trading/tsconfig/base.json' }));
    mkdirSync(path.join(repo, 'packages/shared'), { recursive: true });
    // > 140 KB source file so `git cat-file --batch` streams across multiple pipe chunks.
    const padding = `// ${'quote-tick-history '.repeat(8000)}\n`;
    writeFileSync(path.join(repo, 'packages/shared/ticks.ts'), `${padding}export const TICK = 0.01;\n`);

    // Non-snapshot binary asset (skipped during materialization) + snapshot PNG (retained).
    mkdirSync(path.join(repo, 'docs'), { recursive: true });
    writeFileSync(path.join(repo, 'docs/banner.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    mkdirSync(path.join(repo, 'packages/web/tests/__snapshots__'), { recursive: true });
    writeFileSync(path.join(repo, 'packages/web/tests/__snapshots__/chart.png'), Buffer.from([0x89, 0x50]));

    writeFileSync(
      path.join(repo, 'packages/web/vitest.config.ts'),
      `export default {
        test: {
          include: ['tests/**/*.test.ts'],
          coverage: { thresholds: { lines: 90, branches: 85 } }
        }
      };\n`,
    );
    writeFileSync(path.join(repo, 'playwright.config.ts'), "export default { testDir: './e2e', forbidOnly: true };\n");
    mkdirSync(path.join(repo, '.github/workflows'), { recursive: true });
    writeFileSync(
      path.join(repo, '.github/workflows/ci.yml'),
      'name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n',
    );
    writeFileSync(
      path.join(repo, 'packages/web/tests/orders.test.ts'),
      "import { expect, test } from 'vitest';\nimport { TICK } from '@shared/ticks';\ntest('applies tick size', () => { expect(TICK).toBe(0.01); });\n",
    );
    writeFileSync(
      path.join(repo, 'packages/web/tests/risk.test.ts'),
      "import { expect, test } from 'vitest';\ntest('enforces margin cap', () => { expect(100).toBe(100); });\n",
    );
    mkdirSync(path.join(repo, 'e2e'), { recursive: true });
    writeFileSync(
      path.join(repo, 'e2e/blotter.spec.ts'),
      "import { expect, test } from '@playwright/test';\ntest('renders blotter', async ({ page }) => { await expect(page).toHaveTitle('Blotter'); });\n",
    );

    git(['add', '.'], repo);
    git(['commit', '-m', 'initial'], repo);

    // Subpackage diffGit preserves root node_modules/@trading/tsconfig alias resolution with zero false diffs!
    const cleanSub = await diffGit({
      root: path.join(repo, 'packages/web'),
      baseRef: 'HEAD',
      framework: 'vitest',
    });
    expect(cleanSub.diff.changes).toEqual([]);
    expect(cleanSub.diff.guardrails).toEqual([]);

    // Gitignored dist test file in working tree is ignored by diffWorkspaceGit.
    mkdirSync(path.join(repo, 'dist'), { recursive: true });
    writeFileSync(
      path.join(repo, 'dist/compiled.test.js'),
      "import { test } from 'vitest';\ntest('compiled artifact', () => {});\n",
    );

    // Introduce guardrail weakenings in working tree:
    // 1. Exclude risk.test.ts + lower lines threshold (90 -> 60) + remove branches threshold in vitest.config.ts
    writeFileSync(
      path.join(repo, 'packages/web/vitest.config.ts'),
      `export default {
        test: {
          include: ['tests/**/*.test.ts'],
          exclude: ['tests/risk.test.ts'],
          coverage: { thresholds: { lines: 60 } }
        }
      };\n`,
    );
    // 2. Add a brand-new uncollected spec file on disk
    mkdirSync(path.join(repo, 'orphan'), { recursive: true });
    writeFileSync(
      path.join(repo, 'orphan/uncollected.test.ts'),
      "import { expect, test } from 'vitest';\ntest('never collected', () => { expect(1).toBe(1); });\n",
    );
    // 3. Disable forbidOnly in playwright.config.ts
    writeFileSync(path.join(repo, 'playwright.config.ts'), "export default { testDir: './e2e', forbidOnly: false };\n");
    // 4. Weaken scripts in package.json (remove --forbid-only, add --passWithNoTests, replace with echo, delete test:smoke)
    writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({
        name: 'trading-suite',
        private: true,
        workspaces: ['packages/*'],
        scripts: {
          test: 'vitest run --config packages/web/vitest.config.ts --passWithNoTests || true',
          'test:unit': 'echo skipped',
        },
        devDependencies: { vitest: '5.0.5', '@playwright/test': '1.65.0' },
      }),
    );
    // 5. Weaken CI workflow with continue-on-error: true and if: false
    writeFileSync(
      path.join(repo, '.github/workflows/ci.yml'),
      'name: CI\non: push\njobs:\n  test:\n    if: false\n    runs-on: ubuntu-latest\n    steps:\n      - continue-on-error: true\n        run: npm test\n',
    );

    const wsRes = await diffWorkspaceGit({ root: repo, baseRef: 'HEAD' });
    // dist/compiled.test.js must NOT show up as added or excluded!
    expect(wsRes.diff.guardrails.some((g) => g.relativeFilePath.includes('dist/'))).toBe(false);
    const kinds = new Set(wsRes.diff.guardrails.map((g) => g.kind));
    expect(kinds).toEqual(
      new Set(['file-excluded', 'script-weakened', 'coverage-lowered', 'forbid-only-disabled', 'workflow-weakened']),
    );

    const md = formatDiffMarkdown(wsRes.diff);
    expect(md).toContain('## Guardrails');
    expect(md).toContain('file-excluded');
    expect(md).toContain('workflow-weakened');

    const sarif = formatDiffSarif(wsRes.diff);
    expect(sarif.runs[0].results.some((r) => r.ruleId === 'test-inventory/diff-guardrail-weakened')).toBe(true);

    // Also verify saved-inventory file-not-run guardrail diffing & single-runner markdown guardrails.
    const singleBefore = await scan({
      root: repo,
      framework: 'vitest',
      patterns: ['packages/web/tests/orders.test.ts'],
    });
    const singleAfter = await scan({
      root: repo,
      framework: 'vitest',
      patterns: ['packages/web/tests/*.test.ts'],
    });
    const singleDiff = diffInventories(singleBefore, singleAfter);
    expect(singleDiff.guardrails.some((g) => g.kind === 'file-excluded')).toBe(true);
    expect(formatDiffMarkdown(singleDiff)).toContain('## Guardrails');

    // Commit changes and test commit-to-commit diffGit + diffWorkspaceGit guardrail paths.
    git(['add', '.'], repo);
    git(['commit', '-m', 'tamper'], repo);
    const commitSingle = await diffGit({
      root: repo,
      baseRef: 'HEAD~1',
      headRef: 'HEAD',
      framework: 'playwright',
    });
    expect(commitSingle.diff.guardrails.some((g) => g.kind === 'forbid-only-disabled')).toBe(true);
    const commitWs = await diffWorkspaceGit({ root: repo, baseRef: 'HEAD~1', headRef: 'HEAD' });
    expect(commitWs.diff.guardrails.some((g) => g.kind === 'workflow-weakened')).toBe(true);

    // Guardrail helper edge cases: invalid syntax, symlinks, non-object JSONC.
    expect(hasStaticTestCall('bad.test.ts', 'function (')).toBe(false);
    symlinkSync(path.join(repo, 'e2e/blotter.spec.ts'), path.join(repo, 'e2e/linked.spec.ts'));
    expect(findCandidateTestFiles(repo)).not.toContain('e2e/linked.spec.ts');
    const badPkgRoot = makeTempDir();
    writeFileSync(path.join(badPkgRoot, 'package.json'), '[]');
    expect(diffTreeGuardrails(badPkgRoot, badPkgRoot, singleBefore, singleBefore)).toEqual([]);
  });
});

describe('auditWorkspace, initHooks, --fail-on gates and CLI subcommands', () => {
  it('audits workspaces, formats text/JSON/SARIF scorecards, and enforces --fail-on exit code 1', async () => {
    const dir = makeTempDir();
    git(['init', '-b', 'main'], dir);
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        devDependencies: { vitest: '5.0.5', '@playwright/test': '1.65.0' },
      }),
    );
    writeFileSync(path.join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
    writeFileSync(path.join(dir, 'vitest.config.ts'), "export default { test: { include: ['src/**/*.test.ts'] } };\n");
    writeFileSync(path.join(dir, 'playwright.config.ts'), "export default { testDir: './e2e' };\n");
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    mkdirSync(path.join(dir, 'e2e'), { recursive: true });
    mkdirSync(path.join(dir, 'orphan'), { recursive: true });

    writeFileSync(
      path.join(dir, 'src/orders.test.ts'),
      `
        import { expect, test } from 'vitest';
        test.only('focuses order book', () => { expect(true).toBe(true); });
        test('empty callback', () => {});
        test('no assertions callback', () => {
          const x = 1;
          return x;
        });
        test.skip('skipped without reason', () => {
          const filledQty = Number('2');
          expect(filledQty).toBe(2);
        });
        test.skip('skipped with reason', () => {}); // reason via playwright below
      `,
    );
    writeFileSync(
      path.join(dir, 'e2e/alerts.spec.ts'),
      `
        import { expect, test } from '@playwright/test';
        test('unawaited and sleeping alert check', async ({ page }) => {
          const ms = Number(process.env.WAIT_MS ?? 100);
          await page.waitForTimeout(250);
          await page.waitForTimeout(ms);
          expect(page.locator('.banner')).toBeVisible();
        });
        test('dynamic sleep only', async ({ page }) => {
          await page.waitForTimeout(Number(process.env.WAIT_MS));
        });
        test('literal sleep only', async ({ page }) => {
          await page.waitForTimeout(100);
          await expect(page.locator('.banner')).toBeVisible();
        });
      `,
    );
    writeFileSync(path.join(dir, 'src/broken.test.ts'), 'export const = ;\n');
    writeFileSync(
      path.join(dir, 'orphan/forgotten.test.ts'),
      "import { expect, test } from 'vitest';\ntest('forgotten spec', () => { expect(1).toBe(1); });\n",
    );

    const report = await auditWorkspace({ root: dir });
    expect(report.findings.uncollectedFiles).toEqual([{ relativeFilePath: 'orphan/forgotten.test.ts' }]);
    expect(report.findings.focusedTests).toHaveLength(1);
    expect(report.findings.vacuousAssertions).toHaveLength(1);
    expect(report.findings.unawaitedAssertions).toHaveLength(1);
    expect(report.findings.emptyTests).toHaveLength(1);
    expect(report.findings.assertionlessTests).toHaveLength(1);
    expect(report.findings.skippedWithoutReason.length).toBeGreaterThanOrEqual(1);
    expect(report.findings.fixedWaits.testCount).toBe(3);
    expect(report.findings.scanErrors.length).toBeGreaterThanOrEqual(1);

    const textReport = formatAuditText(report, 1);
    expect(textReport).toContain('Uncollected test files on disk');
    expect(textReport).toContain('Focused tests (.only)');
    expect(textReport).toContain('Unawaited async assertions');
    expect(textReport).toContain('Vacuous assertions');
    expect(textReport).toContain('Fixed waits / sleeps');
    expect(textReport).toContain('...and 2 more');
    expect(textReport).toContain('Scanner errors');

    expect(evaluateAuditFailOn(report, 'any')).toEqual([
      'uncollected',
      'focused',
      'unawaited',
      'vacuous',
      'empty',
      'no-assertions',
      'skipped',
      'skipped-without-reason',
      'fixed-waits',
      'scan-errors',
    ]);
    expect(() => evaluateAuditFailOn(report, '')).toThrow(/must list one or more categories/);
    expect(() => evaluateAuditFailOn(report, 'unknown-cat')).toThrow(/unknown category/);

    // Clean workspace audit prints clean message & default auditWorkspace() uses cwd.
    const cleanRoot = project({
      'package.json': JSON.stringify({ devDependencies: { vitest: '5.0.5' } }),
      'vitest.config.ts': 'export default {};\n',
      'src/clean.test.ts':
        "import { expect, test } from 'vitest';\ntest('fills market order', () => { expect(fill).toBe(100); });\n",
    });
    const prevCwd = process.cwd();
    try {
      process.chdir(cleanRoot);
      const cleanReport = await auditWorkspace();
      expect(formatAuditText(cleanReport)).toContain(
        'No uncollected specs, focused tests, assertion bugs or fixed waits found.',
      );
    } finally {
      process.chdir(prevCwd);
    }
    const emptyWs = await scanWorkspace({ root: project({ 'package.json': '{"name":"empty"}' }) });
    expect(formatAuditText(buildAuditReport(emptyWs))).toContain('Test Suite Audit (none detected)');

    // CLI `audit` subcommand: help, text, json, sarif, fail-on exit code 1, error flags.
    expect((await runCli(['audit', '--help'], dir)).code).toBe(0);
    const cliAuditGate = await runCli(['audit', '--fail-on', 'focused,uncollected'], dir);
    expect(cliAuditGate.code).toBe(1);
    expect(cliAuditGate.stderr).toContain('--fail-on triggered (uncollected, focused)');

    const cliAuditJson = await runCli(['audit', '--format', 'json', '--pretty'], cleanRoot);
    expect(cliAuditJson.code).toBe(0);
    expect((JSON.parse(cliAuditJson.stdout) as AuditReport).summary.testCount).toBe(1);

    const cliAuditSarif = await runCli(['audit', '--format', 'sarif'], dir);
    expect(cliAuditSarif.code).toBe(0);
    expect((JSON.parse(cliAuditSarif.stdout) as SarifLog).version).toBe('2.1.0');

    expect((await runCli(['audit', '--format', 'xml'], dir)).code).toBe(2);
    expect((await runCli(['audit', '--pretty'], dir)).code).toBe(2);
    expect((await runCli(['audit', '--unknown'], dir)).code).toBe(2);
    expect((await runCli(['audit', '--framework', 'invalid'], dir)).code).toBe(2);
    expect((await runCli(['audit', '--fail-on', 'bad'], cleanRoot)).code).toBe(2);

    // CLI top-level `--pattern`, `--strict-related` and `--package-manager auto` (detects pnpm-lock.yaml in `dir`).
    const cliCmds = await runCli(
      ['--pattern', 'e2e/*.spec.ts', '--framework', 'playwright', '--format', 'commands', '--package-manager', 'auto'],
      dir,
    );
    expect(cliCmds.code).toBe(0);
    expect(cliCmds.stdout).toContain('pnpm exec playwright test');
    expect((await runCli(['--package-manager', 'bad'], cleanRoot)).code).toBe(2);

    // Package manager detection for yarn, bun, npm and filesystem root fallback.
    const yarnRoot = project({
      'package.json': JSON.stringify({ devDependencies: { vitest: '5.0.5' } }),
      'yarn.lock': '',
      'vitest.config.ts': 'export default {};\n',
      'a.test.ts': "import { test } from 'vitest';\ntest(' checks spread', () => {});\n",
    });
    expect((await runCli(['--format', 'commands', '--package-manager', 'auto'], yarnRoot)).stdout).toContain(
      'yarn vitest',
    );
    const bunLockRoot = project({
      'package.json': JSON.stringify({ devDependencies: { vitest: '5.0.5' } }),
      'bun.lock': '',
      'vitest.config.ts': 'export default {};\n',
      'a.test.ts': "import { test } from 'vitest';\ntest('checks spread', () => {});\n",
    });
    expect((await runCli(['--format', 'commands', '--package-manager', 'auto'], bunLockRoot)).stdout).toContain(
      'bunx vitest',
    );
    const npmLockRoot = project({
      'package.json': JSON.stringify({ devDependencies: { vitest: '5.0.5' } }),
      'package-lock.json': '{}',
      'vitest.config.ts': 'export default {};\n',
      'a.test.ts': "import { test } from 'vitest';\ntest('checks spread', () => {});\n",
    });
    expect((await runCli(['--format', 'commands', '--package-manager', 'auto'], npmLockRoot)).stdout).toContain(
      'npx vitest',
    );
    expect((await runCli(['--format', 'commands', '--package-manager', 'pnpm'], cleanRoot)).stdout).toContain(
      'pnpm exec vitest',
    );

    // CLI `diff --fail-on` exit code 1 across categories.
    const diffRepo = makeTempDir();
    git(['init', '-b', 'main'], diffRepo);
    writeFileSync(
      path.join(diffRepo, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run' }, devDependencies: { vitest: '5.0.5' } }),
    );
    writeFileSync(
      path.join(diffRepo, 'orders.test.ts'),
      "import { expect, test } from 'vitest';\ntest('fills order', () => { expect(fill).toBe(1); });\ntest('cancels order', () => { expect(cancel).toBe(1); });\n",
    );
    git(['add', '.'], diffRepo);
    git(['commit', '-m', 'base'], diffRepo);

    writeFileSync(
      path.join(diffRepo, 'orders.test.ts'),
      `
        import { expect, test } from 'vitest';
        test.only('fills order', async () => {
          await new Promise((r) => setTimeout(r, 50));
          expect(true).toBe(true);
          expect(Promise.resolve(1)).resolves.toBe(1);
        });
        test('added empty', () => {});
        test('added assertionless', () => { const a = 1; return a; });
      `,
    );
    const diffGate = await runCli(['diff', '--git', 'HEAD', '--fail-on', 'any', '--format', 'markdown'], diffRepo);
    expect(diffGate.code).toBe(1);
    expect(diffGate.stderr).toContain('--fail-on triggered');
    expect((await runCli(['diff', '--git', 'HEAD', '--fail-on', 'nope'], diffRepo)).code).toBe(2);

    const savedBase = scanSource({
      code: "import { expect, test } from 'vitest';\ntest('a', () => { expect(1).toBe(1); });\n",
      relativeFilePath: 'orders.test.ts',
      framework: 'vitest',
    });
    const savedHead = scanSource({
      code: "import { expect, test } from 'vitest';\ntest.skip('a', () => { expect(1).toBe(1); });\n",
      relativeFilePath: 'orders.test.ts',
      framework: 'vitest',
    });
    expect(
      evaluateDiffFailOn(
        diffWorkspace(
          {
            schemaVersion: 1,
            tool: savedBase.tool,
            frameworks: ['vitest'],
            summary: savedBase.summary,
            inventories: [savedBase],
          },
          {
            schemaVersion: 1,
            tool: savedHead.tool,
            frameworks: ['vitest'],
            summary: savedHead.summary,
            inventories: [savedHead],
          },
        ),
        ['newly-skipped'],
      ),
    ).toEqual(['newly-skipped']);
  });

  it('installs idempotent hooks for Claude Code, Cursor, Gemini CLI, Git and Husky via library and CLI', async () => {
    const repo = makeTempDir();
    git(['init', '-b', 'main'], repo);

    // Dry-run leaves disk untouched.
    const dry = await runCli(['init-hooks', '--target', 'all', '--dry-run'], repo);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain('[dry-run] claude: .claude/settings.json (created)');
    expect(existsSync(path.join(repo, '.claude/settings.json'))).toBe(false);

    // Create all 4 targets.
    const created = await runCli(['init-hooks', '--target', 'all'], repo);
    expect(created.code).toBe(0);
    expect(created.stdout).toContain('claude: .claude/settings.json (created)');
    expect(created.stdout).toContain('cursor: .cursor/hooks.json (created)');
    expect(created.stdout).toContain('gemini: .gemini/settings.json (created)');
    expect(created.stdout).toContain('git: .git/hooks/pre-commit (created)');
    expect(DEFAULT_HOOK_FAIL_ON).toContain('assertions-weakened');

    // Second run is idempotent ('unchanged') and auto-detects all 4 existing directories!
    const second = initHooks({ root: repo });
    expect(second.files.every((f) => f.status === 'unchanged')).toBe(true);

    // Updating existing non-empty settings/hook files preserves prior settings.
    const updateDir = makeTempDir();
    mkdirSync(path.join(updateDir, '.claude'), { recursive: true });
    writeFileSync(
      path.join(updateDir, '.claude/settings.json'),
      JSON.stringify({ env: { TZ: 'UTC' }, hooks: { Stop: [] } }),
    );
    mkdirSync(path.join(updateDir, '.cursor'), { recursive: true });
    writeFileSync(path.join(updateDir, '.cursor/hooks.json'), '');
    mkdirSync(path.join(updateDir, '.gemini'), { recursive: true });
    writeFileSync(path.join(updateDir, '.gemini/settings.json'), JSON.stringify({ theme: 'dark', hooks: {} }));
    mkdirSync(path.join(updateDir, '.husky'), { recursive: true });
    writeFileSync(path.join(updateDir, '.husky/pre-commit'), '#!/bin/sh\nnpm run lint');
    chmodSync(path.join(updateDir, '.husky/pre-commit'), 0o755);

    const updated = initHooks({ root: updateDir, failOn: 'focused,newly-skipped' });
    expect(updated.files.map((f) => [f.target, f.relativeFilePath, f.status])).toEqual([
      ['claude', '.claude/settings.json', 'updated'],
      ['cursor', '.cursor/hooks.json', 'updated'],
      ['gemini', '.gemini/settings.json', 'updated'],
      ['git', '.husky/pre-commit', 'updated'],
    ]);
    expect(JSON.parse(readFileSync(path.join(updateDir, '.claude/settings.json'), 'utf8'))).toMatchObject({
      env: { TZ: 'UTC' },
    });
    expect(readFileSync(path.join(updateDir, '.husky/pre-commit'), 'utf8')).toContain('npm run lint');

    // Empty non-git folder auto-defaults to claude; explicit git in non-git folder throws cleanly.
    const bareDir = makeTempDir();
    const prevCwd = process.cwd();
    try {
      process.chdir(bareDir);
      const bareRes = initHooks();
      expect(bareRes.files).toEqual([
        { target: 'claude', relativeFilePath: '.claude/settings.json', status: 'created' },
      ]);
    } finally {
      process.chdir(prevCwd);
    }
    expect(() => initHooks({ root: bareDir, targets: ['git'] })).toThrow(/neither \.git\/ nor \.husky\//);

    // Invalid inputs and malformed existing JSON.
    expect((await runCli(['init-hooks', '--help'], repo)).code).toBe(0);
    expect((await runCli(['init-hooks', '--unknown'], repo)).code).toBe(2);
    expect((await runCli(['init-hooks', '--target', 'vim'], repo)).code).toBe(2);
    expect((await runCli(['init-hooks', '--fail-on', 'invalid-cat'], repo)).code).toBe(2);
    expect(() => initHooks({ root: '' })).toThrow(/options\.root/);
    expect(() => initHooks({ root: path.join(bareDir, 'missing') })).toThrow(/options\.root must be a directory/);
    expect(() => initHooks({ root: bareDir, failOn: '   ' })).toThrow(/options\.failOn/);
    expect(() => initHooks({ root: bareDir, targets: [] })).toThrow(/options\.targets/);

    writeFileSync(path.join(bareDir, '.claude/settings.json'), '[]');
    expect((await runCli(['init-hooks', '--target', 'claude'], bareDir)).code).toBe(2);
  });

  it('covers remaining edge branches across guardrails, audit, hooks, CLI EPIPE and assertion chains', async () => {
    // 1. assertion-call + extract + vitest-config edge branches:
    const edgeAssertion = scanSource({
      code: `
        import { expect } from 'unlisted-trading-assertions';
        import { test } from 'vitest';
        test('exercises unlisted expect.soft, expect.element, non-holding Chai literal, optional expect and empty forEach', async () => {
          expect.soft(1).toBe(1);
          await expect.element(plainObj).toBeVisible();
          const plainObj: any = { to: { be: { true: 1 } } };
          void plainObj.to.be.true;
          expect?.(1).to.be.true;
          [].forEach();
        });
        test('non-holding Chai literal assertion', () => {
          expect(false).to.be.true;
        });
      `,
      relativeFilePath: 'tests/edge-assertions.test.ts',
      framework: 'vitest',
    });
    expect(edgeAssertion.tests[0].assertionCount).toBe(2);
    expect(edgeAssertion.tests[1].vacuousAssertionCount).toBe(0);

    const missingTsExtRoot = project({
      'package.json': JSON.stringify({ devDependencies: { vitest: '5.0.5' } }),
      'tsconfig.json': JSON.stringify({ extends: ['./absent-tsconfig-without-ext'] }),
      'vitest.config.ts': 'export default {};\n',
      'quotes.test.ts': "it('checks quote', () => {});\n",
    });
    const missingTsExtScan = await scan({ root: missingTsExtRoot, framework: 'vitest' });
    expect(missingTsExtScan.tests).toHaveLength(1);

    // 2. hooks edge branches: git-only auto-detect (adds claude + git), duplicate targets, cursor version number, trailing-\n pre-commit.
    const gitOnlyDir = makeTempDir();
    git(['init', '-b', 'main'], gitOnlyDir);
    const gitOnlyHooks = initHooks({ root: gitOnlyDir });
    expect(gitOnlyHooks.files.map((f) => f.target)).toEqual(['claude', 'git']);

    const dupDir = makeTempDir();
    mkdirSync(path.join(dupDir, '.cursor'), { recursive: true });
    writeFileSync(path.join(dupDir, '.cursor/hooks.json'), JSON.stringify({ version: 2, hooks: { stop: [] } }));
    mkdirSync(path.join(dupDir, '.husky'), { recursive: true });
    writeFileSync(path.join(dupDir, '.husky/pre-commit'), '#!/bin/sh\necho ready\n');
    const dupRes = initHooks({ root: dupDir, targets: ['cursor', 'cursor', 'git'] });
    expect(dupRes.files).toHaveLength(2);
    expect(
      (JSON.parse(readFileSync(path.join(dupDir, '.cursor/hooks.json'), 'utf8')) as { version: number }).version,
    ).toBe(2);

    // 3. diff-markdown & sarif guardrail without lineStart, plus guardrails edge cases:
    const baseInv = scanSource({
      code: "import { expect, test } from 'vitest';\ntest('fills market order', () => { expect(fill).toBe(1); });\n",
      relativeFilePath: 'orders.test.ts',
      framework: 'vitest',
    });
    const diffWithNullLine = {
      ...diffInventories(baseInv, baseInv),
      guardrails: [
        {
          kind: 'file-excluded' as const,
          relativeFilePath: 'orders.test.ts',
          lineStart: null,
          message: 'Excluded from runner.',
        },
      ],
    };
    expect(formatDiffMarkdown(diffWithNullLine)).toContain('| file-excluded | orders.test.ts |');
    const sarifNullLine = formatDiffSarif(diffWithNullLine);
    expect(sarifNullLine.runs[0].results[0].locations[0].physicalLocation.region).toBeUndefined();

    // hasStaticTestCall & findCandidateTestFiles edge branches (syntax error, parameterized call, sequence call, missing dir, symlink).
    expect(hasStaticTestCall('bad.test.ts', 'export const = ;')).toBe(false);
    expect(hasStaticTestCall('each.test.ts', "describe.each([1])('lot %i', () => {});")).toBe(true);
    expect(hasStaticTestCall('seq.test.ts', '(0, helper)();')).toBe(false);
    expect(findCandidateTestFiles(path.join(dupDir, 'does-not-exist'))).toEqual([]);
    writeFileSync(path.join(dupDir, 'target.ts'), 'export const X = 1;\n');
    symlinkSync(path.join(dupDir, 'target.ts'), path.join(dupDir, 'linked.test.ts'));
    expect(findCandidateTestFiles(dupDir)).toEqual([]);

    // diffTreeGuardrails & diffInventoryGuardrails edge branches:
    // - pre-existing file-not-run in both before & after
    // - invalid package.json, package.json without scripts, non-string script value, :test suffix, noop ':' script
    // - multiple coverage thresholds of same metric in one config + complete removal of coverage & forbidOnly blocks
    // - symlink inside nested dir + non-yaml file in .github/workflows + duplicate guardrail deduplication
    const gBefore = makeTempDir();
    const gAfter = makeTempDir();
    writeFileSync(
      path.join(gBefore, 'package.json'),
      JSON.stringify({
        scripts: { 'orders:test': 'vitest run', 'noop:test': ':', count: 42 },
      }),
    );
    writeFileSync(path.join(gAfter, 'package.json'), JSON.stringify({ name: 'no-scripts-left' }));
    mkdirSync(path.join(gBefore, 'packages/bad'), { recursive: true });
    mkdirSync(path.join(gAfter, 'packages/bad'), { recursive: true });
    writeFileSync(path.join(gBefore, 'packages/bad/package.json'), 'not-json');
    writeFileSync(path.join(gAfter, 'packages/bad/package.json'), '[]');
    symlinkSync(path.join(gAfter, 'package.json'), path.join(gAfter, 'packages/linked-package.json'));
    // Deep >3 nested dir to exercise depth > 3 cutoff:
    mkdirSync(path.join(gAfter, 'a/b/c/d/e'), { recursive: true });
    writeFileSync(path.join(gAfter, 'a/b/c/d/e/package.json'), '{}');

    writeFileSync(
      path.join(gBefore, 'vitest.config.ts'),
      'export default { projects: [{ coverage: { lines: 80, branches: 75 } }, { coverage: { lines: 95 } }, { coverage: { lines: 70 } }] };\n',
    );
    writeFileSync(path.join(gAfter, 'vitest.config.ts'), 'export default { coverage: { branches: 85 } };\n');
    writeFileSync(path.join(gBefore, 'playwright.config.ts'), 'export default { forbidOnly: !!process.env.CI };\n');
    writeFileSync(path.join(gAfter, 'playwright.config.ts'), 'export default { testDir: "./e2e" };\n');
    mkdirSync(path.join(gBefore, '.github/workflows'), { recursive: true });
    mkdirSync(path.join(gAfter, '.github/workflows'), { recursive: true });
    writeFileSync(path.join(gAfter, '.github/workflows/README.txt'), 'notes\n');
    writeFileSync(path.join(gBefore, '.github/workflows/unchanged.yml'), 'on: push\n');
    writeFileSync(path.join(gAfter, '.github/workflows/unchanged.yml'), 'on: push\n');
    writeFileSync(
      path.join(gBefore, '.github/workflows/build.yml'),
      'on: push\njobs:\n  build:\n    steps:\n      - run: npm run build\n',
    );
    writeFileSync(
      path.join(gAfter, '.github/workflows/build.yml'),
      'on: push\njobs:\n  build:\n    steps:\n      - continue-on-error: true\n        run: npm run build\n',
    );
    writeFileSync(
      path.join(gBefore, '.github/workflows/gate.yml'),
      'on: push\njobs:\n  gate:\n    runs-on: ubuntu-latest\n',
    );
    writeFileSync(
      path.join(gAfter, '.github/workflows/gate.yml'),
      'on: push\njobs:\n  gate:\n    if: false\n    runs-on: ubuntu-latest\n',
    );
    writeFileSync(
      path.join(gAfter, 'dup.test.ts'),
      "import { test } from 'vitest';\ntest('uncollected duplicate', () => {});\n",
    );

    const notRunProj = project({
      'package.json': JSON.stringify({ devDependencies: { '@playwright/test': '1.65.0' } }),
      'playwright.config.ts': "export default { testDir: './e2e' };\n",
      'orphan.spec.ts': "import { test } from '@playwright/test';\ntest('orphan order check', () => {});\n",
    });
    const invWithNotRun = await scan({ root: notRunProj, patterns: ['orphan.spec.ts'], framework: 'playwright' });
    expect(diffInventories(invWithNotRun, invWithNotRun).guardrails).toEqual([]);
    const treeGuards = diffTreeGuardrails(
      gBefore,
      gAfter,
      invWithNotRun,
      invWithNotRun,
      [],
      [
        { kind: 'file-excluded', relativeFilePath: 'dup.test.ts', lineStart: null, message: 'pre' },
        { kind: 'script-weakened', relativeFilePath: 'dup.test.ts', lineStart: null, message: 'first null line' },
        { kind: 'script-weakened', relativeFilePath: 'dup.test.ts', lineStart: null, message: 'second null line' },
      ],
    );
    expect(treeGuards.some((g) => g.kind === 'coverage-lowered' && g.message.includes('95%'))).toBe(true);
    expect(treeGuards.some((g) => g.kind === 'forbid-only-disabled')).toBe(true);
    expect(treeGuards.some((g) => g.kind === 'script-weakened' && g.message.includes('orders:test'))).toBe(true);

    // Single-runner diffGit ignoring untracked gitignored files:
    const singleGitDir = makeTempDir();
    git(['init', '-b', 'main'], singleGitDir);
    writeFileSync(path.join(singleGitDir, '.gitignore'), 'ignored-out/\n');
    writeFileSync(
      path.join(singleGitDir, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run' }, devDependencies: { vitest: '5.0.5' } }),
    );
    writeFileSync(
      path.join(singleGitDir, 'quotes.test.ts'),
      "import { expect, test } from 'vitest';\ntest('prices quote', () => { expect(price).toBe(10); });\n",
    );
    git(['add', '.'], singleGitDir);
    git(['commit', '-m', 'init'], singleGitDir);
    mkdirSync(path.join(singleGitDir, 'ignored-out'), { recursive: true });
    writeFileSync(
      path.join(singleGitDir, 'ignored-out/artifact.test.ts'),
      "import { test } from 'vitest';\ntest('ignored', () => {});\n",
    );
    const singleGitRes = await diffGit({ root: singleGitDir, baseRef: 'HEAD' });
    expect(singleGitRes.diff.changes).toEqual([]);

    // 4. auditWorkspace + buildAuditReport + evaluateDiffFailOn edge branches:
    const auditEdgeRoot = project({
      'package.json': JSON.stringify({
        devDependencies: { '@playwright/test': '1.65.0' },
      }),
      'playwright.config.ts': "export default { testDir: './e2e' };\n",
      'e2e/orders.spec.ts': `
        import { expect, test } from '@playwright/test';
        test(' skips with explicit reason ', async ({ page }) => {
          test.skip(true, 'Venue offline');
          await expect(page).toHaveTitle('Orders');
        });
      `,
      'orphan/one.spec.ts': "import { test } from '@playwright/test';\ntest('orphan 1', () => {});\n",
      'orphan/two.spec.ts': "import { test } from '@playwright/test';\ntest('orphan 2', () => {});\n",
    });
    const prevDir = process.cwd();
    let cwdAudit: AuditReport;
    try {
      process.chdir(auditEdgeRoot);
      cwdAudit = await auditWorkspace();
    } finally {
      process.chdir(prevDir);
    }
    expect(cwdAudit.findings.uncollectedFiles).toHaveLength(2);
    expect(formatAuditText(cwdAudit, 1)).toContain('...and 1 more');

    const patternAudit = await auditWorkspace({
      root: auditEdgeRoot,
      patterns: ['orphan/one.spec.ts', 'e2e/orders.spec.ts'],
    });
    expect(patternAudit.findings.uncollectedFiles).toEqual([{ relativeFilePath: 'orphan/one.spec.ts' }]);

    // buildAuditReport with duplicate error diagnostics & lineStart: null + empty workspace:
    const errDiag = {
      code: 'read-error' as const,
      level: 'error' as const,
      message: 'Unreadable config',
      relativeFilePath: 'vitest.config.ts',
      lineStart: null,
      columnStart: null,
      testId: null,
      source: null,
    };
    const syntheticAudit = buildAuditReport({
      schemaVersion: 1,
      tool: baseInv.tool,
      frameworks: [],
      summary: baseInv.summary,
      inventories: [
        { ...baseInv, diagnostics: [errDiag] },
        { ...baseInv, framework: 'jest', diagnostics: [errDiag] },
      ],
    });
    expect(syntheticAudit.findings.scanErrors).toHaveLength(1);
    const synText = formatAuditText(syntheticAudit);
    expect(synText).toContain('Test Suite Audit (none detected)');
    expect(synText).toContain('vitest.config.ts [read-error]');

    // evaluateDiffFailOn with dynamic fixed wait, added passing test with assertion, and file-excluded guardrail:
    const waitAfter = scanSource({
      code: `
        import { expect, test } from 'vitest';
        test('fills market order', async () => {
          const delay = Number(process.env.DELAY_MS);
          await new Promise((r) => setTimeout(r, delay));
          expect(fill).toBe(1);
        });
        test('validates limit price', () => {
          expect(limitPrice).toBe(42);
        });
      `,
      relativeFilePath: 'orders.test.ts',
      framework: 'vitest',
    });
    const waitDiff = {
      ...diffInventories(baseInv, waitAfter),
      guardrails: diffWithNullLine.guardrails,
    };
    expect(evaluateDiffFailOn(waitDiff, ['fixed-waits', 'uncollected', 'guardrails'])).toEqual([
      'fixed-waits',
      'uncollected',
      'guardrails',
    ]);

    // 5. CLI edge branches: packageManager lockfile walk (yarn.lock, bun.lockb, no lockfile to `/`),
    //    saved-file diff --fail-on, EPIPE on diff & audit, audit error flags.
    const yarnRoot = project({
      'package.json': JSON.stringify({ devDependencies: { vitest: '5.0.5' } }),
      'yarn.lock': '',
      'vitest.config.ts': 'export default {};\n',
      'a.test.ts': "import { test } from 'vitest';\ntest('checks quote', () => {});\n",
    });
    expect((await runCli(['--format', 'commands', '--package-manager', 'auto'], yarnRoot)).stdout).toContain(
      'yarn vitest',
    );

    const bunbRoot = project({
      'package.json': JSON.stringify({ devDependencies: { vitest: '5.0.5' } }),
      'bun.lockb': '',
      'vitest.config.ts': 'export default {};\n',
      'a.test.ts': "import { test } from 'vitest';\ntest('checks quote', () => {});\n",
    });
    expect((await runCli(['--format', 'commands', '--package-manager', 'auto'], bunbRoot)).stdout).toContain(
      'bunx vitest',
    );

    const noLockRoot = project({
      'package.json': JSON.stringify({ devDependencies: { vitest: '5.0.5' } }),
      'vitest.config.ts': 'export default {};\n',
      'a.test.ts': "import { test } from 'vitest';\ntest('checks quote', () => {});\n",
    });
    expect((await runCli(['--format', 'commands', '--package-manager', 'auto'], noLockRoot)).stdout).toContain(
      'npx vitest',
    );
    expect((await runCli(['--package-manager', 'bogus'], noLockRoot)).code).toBe(2);

    // Saved JSON diff --fail-on:
    const jsonDir = makeTempDir();
    const focusedInv = scanSource({
      code: "import { expect, test } from 'vitest';\ntest.only('fills market order', () => { expect(fill).toBe(1); });\n",
      relativeFilePath: 'orders.test.ts',
      framework: 'vitest',
    });
    writeFileSync(path.join(jsonDir, 'old.json'), JSON.stringify(baseInv));
    writeFileSync(path.join(jsonDir, 'new.json'), JSON.stringify(focusedInv));
    const savedDiffGate = await runCli(['diff', 'old.json', 'new.json', '--fail-on', 'focused'], jsonDir);
    expect(savedDiffGate.code).toBe(1);

    // EPIPE handling in diff (both gated=1 and clean=0) & audit (both gated=1 and clean=0) + audit error handling:
    const makeEpipe = () =>
      new Writable({
        write(_c, _e, cb) {
          cb(Object.assign(new Error('epipe'), { code: 'EPIPE' }));
        },
      });
    const nullErr = new Writable({
      write(_c, _e, cb) {
        cb();
      },
    });
    expect(
      await run(['diff', 'old.json', 'new.json', '--fail-on', 'focused'], {
        cwd: jsonDir,
        stdout: makeEpipe(),
        stderr: nullErr,
      }),
    ).toBe(1);
    expect(
      await run(['diff', 'old.json', 'old.json'], {
        cwd: jsonDir,
        stdout: makeEpipe(),
        stderr: nullErr,
      }),
    ).toBe(0);
    expect(
      await run(['audit', '--fail-on', 'uncollected'], {
        cwd: auditEdgeRoot,
        stdout: makeEpipe(),
        stderr: nullErr,
      }),
    ).toBe(1);
    expect(
      await run(['audit'], {
        cwd: noLockRoot,
        stdout: makeEpipe(),
        stderr: nullErr,
      }),
    ).toBe(0);

    expect((await runCli(['audit', '--help'], noLockRoot)).code).toBe(0);
    expect((await runCli(['audit', '--unknown-flag'], noLockRoot)).code).toBe(2);
    expect((await runCli(['audit', '--format', 'xml'], noLockRoot)).code).toBe(2);
    expect((await runCli(['audit', '--format', 'text', '--pretty'], noLockRoot)).code).toBe(2);
    expect((await runCli(['audit', '--format', 'sarif', '--pretty'], noLockRoot)).code).toBe(0);
    expect((await runCli(['audit', '--format', 'json', '--pretty'], noLockRoot)).code).toBe(0);
    expect((await runCli(['audit', 'a.test.ts', '--format', 'json'], noLockRoot)).code).toBe(0);
    expect((await runCli(['audit', '--framework', 'unknown-runner'], noLockRoot)).code).toBe(2);
    expect((await runCli(['audit', '--fail-on', 'unknown-cat'], noLockRoot)).code).toBe(2);
    expect((await runCli(['audit', '--output', jsonDir], noLockRoot)).code).toBe(2);
    expect(
      await run(['audit'], {
        cwd: noLockRoot,
        stdout: new Writable({
          write(_c, _e, cb) {
            cb(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
          },
        }),
        stderr: nullErr,
      }),
    ).toBe(2);
    expect((await runCli(['init-hooks', '--target', '', '--dry-run'], gitOnlyDir)).code).toBe(0);
  });
});
