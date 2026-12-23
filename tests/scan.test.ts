import { symlinkSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { scan, scanSource, type Framework, type ScanOptions } from '../src/index.ts';
import { findFiles, normalizePattern } from '../src/files.ts';
import { DependencyGraph } from '../src/dependency-hash.ts';
import { scanFile } from '../src/scan-file.ts';
import { expectValidInventory, onlyTest } from './helpers.ts';
import { PLAYWRIGHT_PACKAGE, project, VITEST_PACKAGE } from './project.ts';

const SPEC = "import { test } from '@playwright/test';\ntest('fills an order', async () => {});\n";

async function scanProject(root: string, options: Partial<ScanOptions> = {}) {
  const inventory = await scan({ root, patterns: ['tests/**/*.spec.ts'], framework: 'playwright', ...options });
  expectValidInventory(inventory);
  return inventory;
}

/**
 * Barrels in twelve layers of four, each re-exporting all four of the next layer, so that a search that misses them
 * passes 4^11 paths through them. They end in `layer-0-0.ts`.
 */
function barrels(folder: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (let layer = 0; layer < 12; layer++) {
    for (let index = 0; index < 4; index++) {
      files[`${folder}/layer-${layer}-${index}.ts`] =
        layer < 11
          ? [0, 1, 2, 3].map((next) => `export * from './layer-${layer + 1}-${next}';\n`).join('')
          : "export const MARKET_OPEN = '09:30';\n";
    }
  }
  return files;
}

describe('scan', () => {
  it('finds files by glob, sorted, with / in paths, leaving out node_modules, .git and ignored files', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/watchlist.spec.ts': SPEC,
      'tests/orders/market.spec.ts': SPEC,
      'tests/alerts.spec.ts': SPEC,
      'tests/legacy/old.spec.ts': SPEC,
      'tests/node_modules/pkg/vendored.spec.ts': SPEC,
      // Both runners also find files whose path has a name starting with a dot.
      'tests/.auth/login.spec.ts': SPEC,
      'tests/.git/hooks/pre-push.spec.ts': SPEC,
    });
    const inventory = await scanProject(root, { ignore: ['tests/legacy/**'] });
    expect(inventory.tests.map((test) => test.relativeFilePath)).toEqual([
      'tests/.auth/login.spec.ts',
      'tests/alerts.spec.ts',
      'tests/orders/market.spec.ts',
      'tests/watchlist.spec.ts',
    ]);
    expect(inventory.summary.fileCount).toBe(4);
    expect(inventory.frameworkVersion).toBe('1.63.0');
  });

  it('uses the current directory as the default root', async () => {
    const root = project({ 'package.json': PLAYWRIGHT_PACKAGE, 'tests/a.spec.ts': SPEC });
    const cwd = process.cwd();
    process.chdir(root);
    try {
      const inventory = await scan({ patterns: ['tests/*.spec.ts'], framework: 'playwright' });
      expect(inventory.summary.testCount).toBe(1);
    } finally {
      process.chdir(cwd);
    }
  });

  it('reports parse errors and keeps the tests the parser could still read', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/broken.spec.ts':
        "import { test } from '@playwright/test';\ntest('fills', async () => {\n  const = 1;\n});\n",
      'tests/partial.spec.ts': `${SPEC}return;\n`,
      'tests/unfinished.spec.ts': "import { test } from '@playwright/test';\ntest('fills', async () => {\n",
    });
    const inventory = await scanProject(root);
    expect(
      inventory.diagnostics.map((diagnostic) => [diagnostic.relativeFilePath, diagnostic.code, diagnostic.lineStart]),
    ).toEqual([
      ['tests/broken.spec.ts', 'parse-error', 3],
      ['tests/partial.spec.ts', 'parse-error', 3],
      ['tests/unfinished.spec.ts', 'parse-error', 3],
    ]);
    expect(inventory.diagnostics[2]).toMatchObject({ source: null, columnStart: 1 });
    expect(inventory.diagnostics[0]).toMatchObject({
      message: 'The file could not be parsed: Unexpected token',
      source: '=',
    });
    expect(inventory.tests.map((test) => test.relativeFilePath)).toEqual(['tests/partial.spec.ts']);
  });

  it('skips files that are not JavaScript or TypeScript, with a warning for each', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/orders.spec.ts': SPEC,
      'tests/README.md': '# Order tests',
      'tests/data/symbols.json': '{ "symbols": ["AAPL"] }',
    });
    const inventory = await scanProject(root, { patterns: ['tests/**/*'] });
    expect(inventory.summary.fileCount).toBe(1);
    expect(inventory.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.relativeFilePath])).toEqual([
      ['unsupported-file', 'tests/README.md'],
      ['unsupported-file', 'tests/data/symbols.json'],
    ]);
  });

  it('warns when no file matches the patterns', async () => {
    const root = project({ 'package.json': PLAYWRIGHT_PACKAGE, 'tests/orders.spec.ts': SPEC });
    const inventory = await scanProject(root, { patterns: ['e2e/**/*.spec.ts', 'smoke/*.spec.ts'] });
    expect(inventory.diagnostics).toMatchObject([
      {
        code: 'no-files-matched',
        level: 'warning',
        relativeFilePath: '.',
        message: 'No test files match "e2e/**/*.spec.ts", "smoke/*.spec.ts" in the root.',
      },
    ]);
  });

  it('does not report a folder that a pattern names and that does not exist as unreadable', async () => {
    const root = project({ 'package.json': PLAYWRIGHT_PACKAGE, 'tests/orders.spec.ts': SPEC });
    for (const pattern of ['e2e/**/*.spec.ts', 'tests/orders.spec.ts/**/*.ts']) {
      const inventory = await scanProject(root, { patterns: [pattern] });
      expect(inventory.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['no-files-matched']);
    }
  });

  it.each([
    ['playwright', '1.63.0', 'tests', 'tests/**/*.spec.ts'],
    ['vitest', '5.0.3', 'src/', 'src/**/*.test.ts'],
  ] as const)('says how to scan the test files in a folder given as the pattern, for %s', async (...row) => {
    const [framework, frameworkVersion, pattern, example] = row;
    const root = project({
      'tests/orders.spec.ts': SPEC,
      'src/fees.test.ts': "import { test } from 'vitest';\ntest('charges the minimum fee', () => {});\n",
    });
    const inventory = await scanProject(root, { patterns: [pattern], framework, frameworkVersion });
    expect(inventory.diagnostics).toMatchObject([
      {
        code: 'no-files-matched',
        message: `No test files match "${pattern}" in the root. "${pattern}" is a folder; to scan the test files in it, use a pattern such as "${example}".`,
      },
    ]);
  });

  it('says how to scan a folder given with a long run of slashes, without slowing down', async () => {
    const root = project({ 'package.json': PLAYWRIGHT_PACKAGE, 'tests/unit/orders.spec.ts': SPEC });
    const inventory = await scanProject(root, { patterns: [`tests${'/'.repeat(200_000)}unit`] });
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['no-files-matched']);
    expect(inventory.diagnostics[0].message).toMatch(/use a pattern such as "tests\/+unit\/\*\*\/\*\.spec\.ts"\.$/);
  });

  it('does not read files inside a folder named like a test file', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/checkout.spec.ts': SPEC,
      'tests/checkout.spec.ts-snapshots/order-summary.png': 'PNG',
      'tests/chart.spec.ts/candles.png': 'PNG',
    });
    const inventory = await scanProject(root);
    expect(inventory.summary.fileCount).toBe(1);
    expect(inventory.diagnostics).toEqual([]);
  });
});

describe('scan follows a custom test object to its fixtures file', () => {
  const spec = (from: string) =>
    `import { test, expect } from '${from}';\ntest('shows the buying power', async ({ portfolioPage }) => {});\n`;

  it.each([
    [
      'a directory index',
      '../fixtures',
      {
        'fixtures/index.ts': "import { test as base } from '@playwright/test';\nexport const test = base.extend({});\n",
      },
    ],
    [
      'a .js specifier for a .ts file',
      '../fixtures/trading.js',
      {
        'fixtures/trading.ts':
          "import { test as base } from '@playwright/test';\nexport const test = base.extend({});\n",
      },
    ],
    [
      'a re-export',
      '../fixtures/reexport',
      { 'fixtures/reexport.ts': "export { test, expect } from '@playwright/test';\n" },
    ],
    [
      'a re-export of the default',
      '../fixtures/default-reexport',
      { 'fixtures/default-reexport.ts': "export { default as test } from '@playwright/test';\n" },
    ],
    ['an export star', '../fixtures/all', { 'fixtures/all.mts': "export * from '@playwright/test';\n" }],
    [
      'a renamed local export',
      '../fixtures/local',
      {
        'fixtures/local.ts':
          "import { test as base } from '@playwright/test';\nconst trading = base.extend({});\nexport { trading as test };\n",
      },
    ],
    [
      'a CommonJS re-export',
      '../fixtures/commonjs',
      { 'fixtures/commonjs.js': "'use strict';\nmodule.exports = require('@playwright/test');\n" },
    ],
  ])('through %s', async (_, from, files) => {
    const root = project({ 'package.json': PLAYWRIGHT_PACKAGE, 'tests/portfolio.spec.ts': spec(from), ...files });
    const inventory = await scanProject(root);
    expect(inventory.tests.map((test) => test.title)).toEqual(['shows the buying power']);
    expect(inventory.diagnostics).toEqual([]);
  });

  it.each([
    ['.', 'tests/portfolio.spec.ts'],
    ['..', 'tests/portfolio/buying-power.spec.ts'],
  ])("through the index of the folder '%s'", async (from, file) => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      [file]: spec(from),
      'tests/index.ts': "import { test as base } from '@playwright/test';\nexport const test = base.extend({});\n",
    });
    const inventory = await scanProject(root);
    expect(inventory.tests.map((test) => test.title)).toEqual(['shows the buying power']);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('follows a test object used with a title joined from strings', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/routing.spec.ts':
        "import { test } from '../fixtures';\nfor (const venue of ['NASDAQ', 'NYSE']) {\n  test(venue + ' rejects odd lots', async () => {});\n  test('routes market orders to ' + venue, async () => {});\n}\n",
      'fixtures/index.ts': "import { test as base } from '@playwright/test';\nexport const test = base.extend({});\n",
    });
    const inventory = await scanProject(root);
    expect(inventory.tests.map((test) => [test.title, test.isInLoop])).toEqual([
      ["venue + ' rejects odd lots'", true],
      ["'routes market orders to ' + venue", true],
    ]);
  });

  it('follows a test object whose every call takes its title from a constant', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/ticket.spec.ts':
        "import { test } from '../fixtures';\nimport { TITLES } from '../test-data/titles';\nconst CANCEL = 'cancels a stale quote';\ntest(CANCEL, async ({ page }) => {});\ntest(TITLES.fill, async ({ page }) => {});\n",
      'test-data/titles.ts': "export const TITLES = { fill: 'fills a limit order' };\n",
      'fixtures/index.ts': "import { test as base } from '@playwright/test';\nexport const test = base.extend({});\n",
    });
    const inventory = await scanProject(root);
    expect(inventory.tests.map((test) => test.title)).toEqual(['cancels a stale quote', 'fills a limit order']);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('follows a re-exported Vitest describe and test whatever their first call looks like', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'tests/fees.test.ts':
        "import { describe, test } from './runner';\nconst DESK = 'equities desk';\nconst OVERRIDE = null;\ndescribe(DESK, () => {\n  test(OVERRIDE ?? 'charges the minimum fee', () => {});\n});\ndescribe('fx desk', () => {\n  test('charges the exchange fee', () => {});\n});\n",
      'tests/runner.ts': "export { describe, test } from 'vitest';\n",
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.tests.map((test) => test.fullName)).toEqual([
      'equities desk > charges the minimum fee',
      'fx desk > charges the exchange fee',
    ]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('follows a Jest describe a local CommonJS module takes from @jest/globals and exports again', async () => {
    const root = project({
      'package.json': JSON.stringify({ devDependencies: { jest: '30.5.2' } }),
      'tests/runner.js':
        "const { describe, it } = require('@jest/globals');\n\nmodule.exports = { describe, it };\nmodule.exports.suite = describe;\n",
      'tests/fees.test.js':
        "const { describe, it, suite } = require('./runner');\n\ndescribe('fees desk', () => {\n  it('charges the minimum fee', () => {});\n});\ndescribe.skip('fx desk', () => {\n  it('books the forward points', () => {});\n});\nsuite('rates desk', () => {\n  it('accrues the coupon', () => {});\n});\n",
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.js'], framework: 'jest' });
    expect(inventory.tests.map((test) => [test.fullName, test.state])).toEqual([
      ['fees desk > charges the minimum fee', 'active'],
      ['fx desk > books the forward points', 'skip'],
      ['rates desk > accrues the coupon', 'active'],
    ]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('keeps a file loaded when a helper it imports throws only from a function nothing calls', async () => {
    const root = project({
      'package.json': JSON.stringify({ devDependencies: { jest: '30.5.2' } }),
      'tests/venues.js': `const { describe, test } = require('@jest/globals');

function venueTests(venue) {
  describe.each([])(\`\${venue} routes %s\`, (side) => {
    test('nets a fill', () => {});
  });
}
module.exports = { venueTests };
`,
      'tests/fees.test.js': `const { describe, test } = require('@jest/globals');
const { venueTests } = require('./venues');

const legacyDeskTests = () => {
  describe('legacy desk', () => {
    venueTests('NYSE');
  });
};
test('books the commission', () => {});
`,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.js'], framework: 'jest' });
    expect(inventory.tests.map((test) => [test.fullName, test.state])).toEqual([
      ['legacy desk > NYSE routes %s > nets a fill', 'active'],
      ['books the commission', 'active'],
    ]);
    expect(inventory.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.lineStart])).toEqual([
      ['test-in-function', 6],
      ['describe-throws', 6],
    ]);
  });

  it('follows a test function a local module exports again when its first test passes the body by name and a timeout', async () => {
    const root = project({
      'package.json': JSON.stringify({ devDependencies: { jest: '30.5.2' } }),
      'tests/runner.js': "const { test } = require('@jest/globals');\n\nmodule.exports = { test };\n",
      'tests/margin.test.js': `const { test } = require('./runner');

const TITLES = { call: 'raises a margin call' };
const checkMargin = () => {};
test(TITLES.call, checkMargin, 10_000);
`,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.js'], framework: 'jest' });
    expect(inventory.tests.map((test) => [test.fullName, test.state])).toEqual([['raises a margin call', 'active']]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('collects a re-exported Vitest declaration with an extra argument after its body', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'runner.js': "export { it as checkOrder } from 'vitest';",
      'orders.test.js': [
        "import { checkOrder } from './runner.js';",
        "checkOrder('reserves the order quantity', { timeout: 2000 }, () => {}, 10000);",
      ].join('\n'),
    });
    const inventory = await scan({ root, patterns: ['orders.test.js'], framework: 'vitest' });
    expect(inventory.tests.map((test) => [test.title, test.timeout])).toEqual([['reserves the order quantity', 2000]]);
  });

  it('follows a test function a local module exports again when a condition or a function chooses it', async () => {
    const root = project({
      'package.json': JSON.stringify({ devDependencies: { jest: '30.5.2' } }),
      'tests/runner.js': "const { it, test } = require('@jest/globals');\n\nmodule.exports = { it, test };\n",
      'tests/runner.mjs': "export { it, test } from '@jest/globals';\n",
      'tests/borrow.test.js': `const { test } = require('./runner');

function onDesk(open) {
  return open ? test : test.skip;
}
onDesk(!process.env.TRADING_LIVE_FEED)('locates shares to borrow', () => {});
`,
      'tests/margin.test.mjs': `import { it } from './runner.mjs';

(process.env.TRADING_LIVE_FEED ? it : it.skip)('raises a margin call', () => {});
`,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.{js,mjs}'], framework: 'jest' });
    // As with a direct import, only what every choice has applies.
    expect(inventory.tests.map((test) => [test.fullName, test.state])).toEqual([
      ['locates shares to borrow', 'active'],
      ['raises a margin call', 'active'],
    ]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('follows a default export', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/portfolio.spec.ts':
        "import test from '../fixtures/default';\ntest('shows the buying power', async () => {});\n",
      'fixtures/default.ts': "import { test as base } from '@playwright/test';\nexport default base.extend({});\n",
    });
    expect((await scanProject(root)).summary.testCount).toBe(1);
  });

  it.each([
    ['is missing', {}, 'could not be read'],
    ['is a directory without an index', { 'fixtures/empty/.keep': '' }, 'could not be read'],
    [
      'builds test in a way that is not recognized',
      {
        'fixtures/index.ts':
          "import { test as base } from '@playwright/test';\nexport const test = withAccount(base);\n",
      },
      'does not export a Playwright test object that could be recognized',
    ],
    [
      're-exports from a missing local file',
      { 'fixtures/index.ts': "export { test } from './base';\n" },
      "re-exports it from './base', which could not be read",
    ],
    [
      're-exports an import from a missing local file',
      { 'fixtures/index.ts': "import { test } from './base';\nexport { test };\n" },
      "re-exports it from './base', which could not be read",
    ],
    [
      'builds test from a missing local file',
      { 'fixtures/index.ts': "import { base } from './base';\nexport const test = base.extend({});\n" },
      "builds it from './base', which could not be read",
    ],
    [
      're-exports everything from a missing local file',
      { 'fixtures/index.ts': "export * from './base';\n" },
      "re-exports it from './base', which could not be read",
    ],
    [
      're-exports a missing module with CommonJS',
      { 'fixtures/index.js': "'use strict';\nmodule.exports = require('./vendor/playwright');\n" },
      "re-exports it from './vendor/playwright', which could not be read",
    ],
    [
      'exports a variable holding a test object built from a missing local file',
      {
        'fixtures/index.ts':
          "import { baseTest } from './base';\nconst browserTest = baseTest.extend({});\nexport const test = browserTest;\n",
      },
      "builds it from './base', which could not be read",
    ],
    [
      'renames a test object built from a missing local file',
      {
        'fixtures/index.ts':
          "import { baseTest } from './base';\nconst browserTest = baseTest.extend({});\nexport { browserTest as test };\n",
      },
      "builds it from './base', which could not be read",
    ],
    [
      'takes test from a member of an object from a missing local file',
      { 'fixtures/index.ts': "import { accounts } from './accounts';\nexport const test = accounts.paperTest;\n" },
      "builds it from './accounts', which could not be read",
    ],
    [
      'picks test with a condition, from a missing local file on either side',
      {
        'fixtures/index.ts':
          "import { paperTest } from './paper';\nexport const test = process.env.LIVE ? undefined : paperTest;\n",
      },
      "builds it from './paper', which could not be read",
    ],
    [
      'passes a test object from a missing local file to a helper, after a spread',
      {
        'fixtures/index.ts':
          "import { brokerFixtures } from './fixtures';\nimport { accountTest } from './accounts';\nexport const test = withBroker(...brokerFixtures, accountTest);\n",
      },
      "builds it from './accounts', which could not be read",
    ],
    [
      'builds test with an expression the scan does not follow',
      {
        'fixtures/index.ts':
          "import { test as base } from '@playwright/test';\nimport { fixtures } from './fixtures';\nexport const test = [base.extend(fixtures)][0];\n",
      },
      'does not export a Playwright test object that could be recognized',
    ],
    [
      'builds test from a local file that does not export one',
      {
        'fixtures/index.ts': "export { test } from './accounts';\n",
        'fixtures/accounts.ts': "import { test as paper } from './paper';\nexport const test = paper.extend({});\n",
        'fixtures/paper.ts': "export const test = { account: 'paper' };\n",
      },
      "re-exports it from './accounts', which builds it from './paper', which does not export a Playwright test object that could be recognized",
    ],
    [
      're-exports test from itself through another file',
      {
        'fixtures/index.ts': "export { test } from './accounts';\n",
        'fixtures/accounts.ts': "export { test } from './index';\n",
      },
      "re-exports it from './accounts', which re-exports it from './index', which imports it back, in a cycle",
    ],
    [
      'builds test from its own variables in a way that is not recognized',
      {
        'fixtures/index.ts':
          "import { test as base } from '@playwright/test';\nconst trader = withAccount(base);\nexport const test = mergeAccounts(trader, trader);\n",
      },
      'does not export a Playwright test object that could be recognized',
    ],
    [
      'does not export the name',
      {
        'fixtures/index.ts':
          "import { test as base } from '@playwright/test';\nexport const trading = base.extend({});\nexport default 1;\nexport * as all from '@playwright/test';\n",
      },
      'does not export a Playwright test object that could be recognized',
    ],
    [
      'requires Playwright and exports an object of fixtures with CommonJS',
      {
        'fixtures/index.js':
          "const { test: base } = require('@playwright/test');\nconst fixtures = { test: base.extend({}) };\nmodule.exports = fixtures;\n",
      },
      'does not export a Playwright test object that could be recognized',
    ],
    [
      'builds test with a function from a CommonJS module',
      {
        'fixtures/index.ts': "import { defineBrokerTest } from './define';\nexport const test = defineBrokerTest();\n",
        'fixtures/define.js':
          "const { test: base } = require('@playwright/test');\nexports.defineBrokerTest = () => base.extend({});\n",
      },
      "builds it from './define', which does not export a function that returns a test object that could be recognized",
    ],
    [
      'exports something else from Playwright under the name',
      { 'fixtures/index.ts': "export { expect, expect as test } from '@playwright/test';\n" },
      'does not export a Playwright test object that could be recognized',
    ],
    [
      'reaches it through more modules than are followed',
      Object.fromEntries(
        Array.from({ length: 17 }, (_, index): [string, string] => [
          index === 0 ? 'fixtures/index.ts' : `fixtures/layer-${index}.ts`,
          `export * from './layer-${index + 1}';\n`,
        ]),
      ),
      `${Array.from({ length: 16 }, (_, index) => `re-exports it from './layer-${index + 1}', which `).join('')}is more than 16 modules deep`,
    ],
    ['does not parse', { 'fixtures/index.ts': 'export const test = ;\n' }, 'could not be parsed'],
  ])('reports a fixtures file that %s', async (_, files, reason) => {
    const fixtures = Object.keys(files).some((name) => name.startsWith('fixtures/empty'))
      ? '../fixtures/empty'
      : '../fixtures';
    const root = project({ 'package.json': PLAYWRIGHT_PACKAGE, 'tests/portfolio.spec.ts': spec(fixtures), ...files });
    const inventory = await scanProject(root);
    expect(inventory.tests).toEqual([]);
    expect(inventory.diagnostics).toMatchObject([
      {
        code: 'unresolved-test-import',
        message: `'test' is imported from '${fixtures}', which ${reason}; tests that use it are missing.`,
      },
    ]);
  });

  it('follows a fixtures file that requires Playwright and exports test with CommonJS', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/portfolio.spec.ts': spec('../fixtures'),
      'fixtures/index.js':
        "const { test: base } = require('@playwright/test');\nmodule.id = 'fixtures';\nexports.test = base.extend({});\n",
    });
    const inventory = await scanProject(root);
    expect(inventory.tests).toHaveLength(1);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('reports test functions and describes through modules it cannot follow, but not helpers or calls in tests', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/routing.spec.ts': [
        "import { test } from '@playwright/test';",
        "import { join } from 'node:path';",
        "import { formatQuote } from '../src';",
        "import { brokerTest, withMarketData } from '../missing';",
        "import { checkoutTest } from '../missing-checkout';",
        "import { base } from './broken';",
        "const venues = join('fixtures', fileName);",
        "formatQuote('AAPL', () => 'USD');",
        "withMarketData('AAPL', async () => {});",
        "brokerTest('routes a market order to NASDAQ', async () => {});",
        "base.describe('order routing', () => {});",
        "test('pays by card', async ({ page }) => {",
        "  await checkoutTest.step('enters the card number', async () => {});",
        '});',
        '',
      ].join('\n'),
      'src/index.ts': "export * from './quotes';\n",
      'tests/broken.ts': 'export const base = ;\n',
    });
    const inventory = await scanProject(root);
    expect(inventory.tests.map((test) => test.title)).toEqual(['pays by card']);
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      "'brokerTest' is imported from '../missing', which could not be read; tests that use it are missing.",
      "'base' is imported from './broken', which could not be parsed; tests that use it are missing.",
      // The file's top-level calls run when it loads, so what they use is in every test's dependencyHash; by file and
      // position.
      "'./quotes' could not be read, so dependencyHash doesn't cover it.",
      "'../missing' could not be read, so dependencyHash doesn't cover it.",
      "'../missing-checkout' could not be read, so dependencyHash doesn't cover it.",
      "'./broken' could not be parsed, so dependencyHash doesn't cover it.",
    ]);
  });

  it('reports a Vitest test function called through a member it does not know, or with a timeout after the body', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      // As a package that extends Vitest's `it` with methods of its own.
      'tests/support/trading-vitest.ts':
        "import * as internal from './internal';\nexport * from 'vitest';\nexport const it = internal.it;\n",
      'tests/orders.test.ts': [
        "import { describe, it } from './support/trading-vitest';",
        "import { ledgerTest } from './support/missing';",
        "describe('order fills', () => {",
        "  it.effect('fills a market order', () => {});",
        "  it.effect.skipIf(process.env.CI)('fills a limit order', () => {});",
        "  ledgerTest('records the fill in the ledger', async ({ ledger }) => {}, 60_000);",
        '});',
        '',
      ].join('\n'),
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.suites.map((suite) => suite.title)).toEqual(['order fills']);
    expect(inventory.tests).toEqual([]);
    expect(inventory.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.lineStart])).toEqual([
      ['unresolved-test-import', 1],
      ['unresolved-test-import', 2],
    ]);
    expect(inventory.diagnostics[0].message).toBe(
      "'it' is imported from './support/trading-vitest', which does not export a Vitest test object that could be recognized; tests that use it are missing.",
    );
  });

  it('says nothing about a local module that has nothing to do with Playwright', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/quotes.spec.ts':
        "import { test } from '@playwright/test';\nimport { withRetry, poll, stressTest } from '../helpers/retry';\nwithRetry('quotes', async () => {});\npoll(async () => {});\nstressTest('flash crash', async () => {});\ntest('shows a quote', async () => {});\n",
      'helpers/retry.ts':
        'export function withRetry(name: string, run: () => Promise<void>) {}\nexport function poll() {}\nexport function stressTest(scenario: string, run: () => Promise<void>) {}\n',
    });
    const inventory = await scanProject(root);
    expect(inventory.tests.map((test) => test.title)).toEqual(['shows a quote']);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('reads a describe function taken from a test object in a fixtures file', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/orders-table.spec.ts':
        "import { test } from '../fixtures';\nconst describeOnPlatform = process.env.PLATFORM ? test.describe.serial : test.describe;\ndescribeOnPlatform('orders table', () => {\n  test('sorts by symbol', async ({ page }) => {});\n});\n",
      'fixtures/index.ts': "import { test as base } from '@playwright/test';\nexport const test = base.extend({});\n",
    });
    const inventory = await scanProject(root);
    expect(inventory.tests.map((test) => test.fullName)).toEqual(['orders table > sorts by symbol']);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('follows a body passed by name', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/certification.spec.ts':
        "import { test } from '@playwright/test';\nconst checkCertificate = async () => {};\ntest('shows the certificate', checkCertificate);\ntest.skip('hides an expired certificate', checkCertificate);\n",
    });
    const inventory = await scanProject(root);
    expect(inventory.tests.map((test) => [test.title, test.state])).toEqual([
      ['shows the certificate', 'active'],
      ['hides an expired certificate', 'skip'],
    ]);
    // The function passed by name is in the file, so its code is hashed.
    expect(inventory.tests[0].bodyHash).toMatch(/^[0-9a-f]{16}$/);
    expect(inventory.tests[1].bodyHash).toBe(inventory.tests[0].bodyHash);
  });

  it('follows test objects through barrels and extend chains across files', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/portfolio.spec.ts': spec('../fixtures'),
      'fixtures/index.ts': "export * from './trading';\nexport { expect } from '@playwright/test';\n",
      'fixtures/trading.ts':
        "import { test as accounts } from './accounts';\nexport const test = accounts.extend<{ venue: string }>({ venue: 'NASDAQ' });\n",
      'fixtures/accounts.ts':
        "import { test as base } from './base';\nexport const test = base.extend({ account: 'paper' });\n",
      'fixtures/base.ts': "export { test } from '@playwright/test';\n",
    });
    const inventory = await scanProject(root);
    expect(inventory.tests.map((test) => test.title)).toEqual(['shows the buying power']);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('recognizes a test object a test file builds from an imported one, without reading it on trust', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/orders.spec.ts':
        "import { test as base } from '../fixtures';\nconst buyTest = base.extend({ side: 'buy' });\nconst sellTest = base.extend({ side: 'sell' });\nbuyTest('places a market order', async ({ side }) => {});\nsellTest('closes a position', async ({ side }) => {});\n",
      'fixtures/index.ts':
        "import { test as base } from '@playwright/test';\nexport const test = base.extend({ account: 'paper' });\n",
    });
    const inventory = await scanProject(root);
    expect(inventory.tests.map((test) => test.title)).toEqual(['places a market order', 'closes a position']);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('recognizes a Vitest test object a test file builds from an imported one', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'tests/fees.test.ts':
        "import { test as base } from './context';\nconst withBroker = base.extend({ broker: 'paper' });\nconst withVenue = base.extend({ venue: 'NASDAQ' });\nwithBroker('charges the minimum', () => {});\nwithVenue('charges the exchange fee', () => {});\n",
      'tests/context.ts': "export { test } from 'vitest';\n",
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.tests.map((test) => test.title)).toEqual(['charges the minimum', 'charges the exchange fee']);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('follows each name once, even when used many times', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/portfolio.spec.ts':
        "import { test } from '../fixtures';\ntest.describe('portfolio', () => {});\ntest('a', async () => {});\ntest('b', async () => {});\n",
    });
    expect((await scanProject(root)).diagnostics).toHaveLength(1);
  });

  it('follows each fixtures file once, however many re-exports lead to it', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      ...barrels('fixtures'),
      'fixtures/index.ts': "export * from './layer-0-0';\nexport * from './trading';\n",
      'fixtures/trading.ts':
        "import { test as base } from '@playwright/test';\nexport const test = base.extend({ account: 'paper' });\nexport { expect } from '@playwright/test';\n",
      'tests/portfolio.spec.ts': spec('../fixtures'),
    });
    const inventory = await scanProject(root);
    expect(inventory.tests.map((test) => test.title)).toEqual(['shows the buying power']);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('follows a Vitest test object extended in a local file', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'tests/fees.test.ts':
        "import { test, describe, tradingTest } from './context';\nimport { it as check } from './context';\ndescribe('fees', () => {\n  test.skip('charges the minimum', ({ broker }) => {});\n  check('rounds up', () => {});\n  tradingTest('charges the exchange fee', () => {});\n});\n",
      'tests/context.ts':
        "import { test as base } from 'vitest';\nexport const test = base.extend({ broker: 'paper' });\nexport const tradingTest = test.extend({ venue: 'NASDAQ' });\nexport { describe, it } from 'vitest';\n",
      'tests/missing.test.ts': "import { it } from './nowhere';\nit.each([1])('never found %s', () => {});\n",
      'tests/other.test.ts': "import { it } from './context-other';\nit('never found', () => {});\n",
      'tests/broken.test.ts': "import { it } from './broken';\nit('never found', () => {});\n",
      'tests/broken.ts': 'export const it = ;\n',
      'tests/relay.test.ts': "import { it } from './relay';\nit('found through the relay', () => {});\n",
      'tests/relay.ts': "export * from './context';\n",
      'tests/quiet.test.ts':
        "import { compile } from './missing-compiler';\nimport { parse } from './broken';\ncompile('<div/>', () => {});\nparse('x', () => {});\n",
      'tests/context-other.ts': "import { test } from 'vitest';\nexport const it = makeTest(test);\n",
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.tests.map((test) => [test.fullName, test.state])).toEqual([
      ['fees > charges the minimum', 'skip'],
      ['fees > rounds up', 'active'],
      ['fees > charges the exchange fee', 'active'],
      ['found through the relay', 'active'],
    ]);
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      "'it' is imported from './broken', which could not be parsed; tests that use it are missing.",
      "'it' is imported from './nowhere', which could not be read; tests that use it are missing.",
      "'it' is imported from './context-other', which does not export a Vitest test object that could be recognized; tests that use it are missing.",
    ]);
  });

  it('follows a test object a fixtures file builds with a function, in the file or imported', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'tests/support/broker.ts': `import { test as base } from 'vitest';
const brokerTest = base.extend({ broker: 'paper' });
export function defineDeskTest(desk: string) {
  const test = brokerTest.extend({ desk });
  return test;
}
export default defineDeskTest;
export { defineDeskTest as defineTradingDeskTest };
export async function defineLiveDeskTest(desk: string) {
  return brokerTest.extend({ desk });
}
`,
      'tests/support/live.ts':
        "import { defineLiveDeskTest } from './broker';\nexport const liveTest = defineLiveDeskTest('live');\n",
      'tests/support/futures.ts': `import { defineTradingDeskTest } from './broker';
const deskTest = defineTradingDeskTest('futures');
export const futuresTest = deskTest.extend({ exchange: 'CME' });
`,
      // It doesn't import Vitest itself, as a file that extends what another fixtures file defines.
      'tests/support/desk.ts': `import { defineDeskTest as defineBrokerDeskTest } from './broker';
let sessionId: string | undefined;
export function defineDeskTest(desk: string) {
  const test = defineBrokerDeskTest(desk).extend({ ledger: 'main' });
  return test;
}
const test = defineDeskTest('equities');
export { test };
`,
      'tests/support/options.ts':
        "import defineDeskTest from './broker';\nexport const optionsTest = defineDeskTest('options');\n",
      // What the scan can't see through is reported, though these files don't import Vitest.
      'tests/support/warmup.ts':
        'function withWarmup<T>(api: T): T {\n  return new Proxy(api, {});\n}\nconst ledgerTest = await withWarmup(openLedger());\nexport { ledgerTest };\n',
      'tests/support/swaps.ts': 'export const swapTest = factory.create();\n',
      'tests/support/loop.ts': `function roundTrip(): unknown {
  return roundTrip();
}
function relay(): unknown {
  return relayTest;
}
export const roundTripTest = roundTrip();
export const relayTest = relay();
`,
      'tests/support/remote.ts':
        "import { defineRemoteTest } from './missing';\nexport const remoteTest = defineRemoteTest();\n",
      // A helper named like a test that is only a function says nothing.
      'tests/support/quotes.ts': 'export function quoteTest(title: string, run: () => void) {\n  run();\n}\n',
      'tests/orders.test.ts': `import { test } from './support/desk';
import { optionsTest } from './support/options';
import { futuresTest } from './support/futures';
import { ledgerTest } from './support/warmup';
import { swapTest } from './support/swaps';
import { relayTest, roundTripTest } from './support/loop';
import { remoteTest } from './support/remote';
import { liveTest } from './support/live';
import { quoteTest } from './support/quotes';
test('fills a block trade', ({ desk, ledger }) => {});
optionsTest('fills a covered call', ({ desk }) => {});
futuresTest('rolls a contract', ({ desk }) => {});
ledgerTest('records the fill', ({ ledger }) => {});
swapTest('prices a swap', () => {});
roundTripTest('sends a round trip', () => {});
relayTest('relays an order', () => {});
remoteTest('routes to the remote desk', () => {});
liveTest('sends a live order', () => {});
quoteTest('quotes AAPL', () => {});
`,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.tests.map((test) => test.title)).toEqual([
      'fills a block trade',
      'fills a covered call',
      'rolls a contract',
    ]);
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      "'ledgerTest' is imported from './support/warmup', which builds it with withWarmup(), which is not followed; tests that use it are missing.",
      "'swapTest' is imported from './support/swaps', which builds it with factory.create(), which is not followed; tests that use it are missing.",
      "'relayTest' is imported from './support/loop', which builds it with relay(), which is not followed; tests that use it are missing.",
      "'roundTripTest' is imported from './support/loop', which builds it with roundTrip(), which is not followed; tests that use it are missing.",
      "'remoteTest' is imported from './support/remote', which builds it from './missing', which could not be read; tests that use it are missing.",
      // An async function returns a promise.
      "'liveTest' is imported from './support/live', which builds it from './broker', which does not export a function that returns a test object that could be recognized; tests that use it are missing.",
      "'./missing' could not be read, so dependencyHash doesn't cover it.",
    ]);
  });

  it('names the module or call a fixtures file builds its test object with, when that is not followed', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'tests/support/margin.ts': `import { brokerTest } from './missing';
function defineMarginTest() {
  return brokerTest.extend({ margin: true });
}
export const marginTest = defineMarginTest();
`,
      'tests/support/session.ts':
        'async function openSession() {\n  return createSession();\n}\nexport const sessionTest = openSession();\n',
      'tests/support/rates.ts': "import { defineRatesTest } from './missing';\nexport default defineRatesTest();\n",
      'tests/support/fx.ts': 'export default connectFxDesk();\n',
      // The function builds it, not the value passed to it.
      'tests/support/desks.ts': "export const bondDesk = { desk: 'bonds' };\n",
      'tests/support/bond-broker.ts':
        'export function defineBondTest(desk: object) {\n  return createBroker(desk);\n}\n',
      'tests/support/bonds.ts':
        "import { bondDesk } from './desks';\nimport { defineBondTest } from './bond-broker';\nexport const bondTest = defineBondTest(bondDesk);\n",
      'tests/orders.test.ts': `import { marginTest } from './support/margin';
import { sessionTest } from './support/session';
import ratesTest from './support/rates';
import fxTest from './support/fx';
import { bondTest } from './support/bonds';
marginTest('opens a margin account', () => {});
sessionTest('opens a session', () => {});
ratesTest('quotes a swap', () => {});
fxTest('quotes a forward', () => {});
bondTest('prices a bond', () => {});
`,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.tests).toEqual([]);
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      "'marginTest' is imported from './support/margin', which builds it from './missing', which could not be read; tests that use it are missing.",
      "'sessionTest' is imported from './support/session', which builds it with openSession(), which is not followed; tests that use it are missing.",
      "'ratesTest' is imported from './support/rates', which builds it from './missing', which could not be read; tests that use it are missing.",
      "'fxTest' is imported from './support/fx', which builds it with connectFxDesk(), which is not followed; tests that use it are missing.",
      "'bondTest' is imported from './support/bonds', which builds it from './bond-broker', which does not export a function that returns a test object that could be recognized; tests that use it are missing.",
    ]);
  });

  it('reads each function a fixtures file builds its test object with once, however many calls lead to it', async () => {
    // Each function returns what the next one does, in two places: read at each call, the last would be read 2^30 times.
    const sessions = Array.from(
      { length: 30 },
      (_, level) =>
        `function session${level}(desk: string) {\n  if (desk === 'crypto') return session${level + 1}(desk);\n  return session${level + 1}(desk);\n}\n`,
    ).join('');
    const root = project({
      'package.json': VITEST_PACKAGE,
      'tests/support/fixtures.ts': `import { test as base } from 'vitest';
${sessions}function session30(desk: string) {
  return base.extend({ desk });
}
export const test = session0('equities');
`,
      'tests/orders.test.ts':
        "import { test } from './support/fixtures';\ntest('fills a market order', ({ desk }) => {});\n",
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(onlyTest(inventory).title).toBe('fills a market order');
    expect(inventory.diagnostics).toEqual([]);
  });

  it('follows a Playwright test object a fixtures file builds with a function', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      // It builds on a test object from the fixtures file that imports it.
      'tests/accounts.ts': `import { brokerTest } from './fixtures';
export const defineAccountTest = (account: string) => brokerTest.extend({ account });
`,
      'tests/desks.ts': `import { test as base } from '@playwright/test';
export default (desk: string) => base.extend({ desk });
`,
      'tests/fixtures.ts': `import { test as base } from '@playwright/test';
import { defineAccountTest } from './accounts';
import defineDeskTest from './desks';
export const brokerTest = base.extend({ broker: 'paper' });
export const test = defineAccountTest('paper');
export const deskTest = defineDeskTest('equities');
`,
      'tests/orders.spec.ts': `import { deskTest, test } from './fixtures';
test('fills a market order', async ({ account }) => {});
deskTest('fills a block trade', async ({ desk }) => {});
`,
    });
    const inventory = await scanProject(root);
    expect(inventory.tests.map((test) => test.title)).toEqual(['fills a market order', 'fills a block trade']);
    expect(inventory.diagnostics).toEqual([]);
  });
});

describe('scan follows helper functions imported from other files', () => {
  const ORDERS_HELPERS = `import { test } from '@playwright/test';

export function validatesQuantity(side: string) {
  test.skip(side === 'short', 'Short sells need a borrow check');
  // TRD-218 short sells need a borrow check first
  test(\`\${side} rejects a zero quantity\`, async ({ page }) => {});
}
`;

  it('records the tests at each call, at the call, with where the helper writes them', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'helpers/orders.ts': ORDERS_HELPERS,
      'tests/orders.spec.ts': `import { test } from '@playwright/test';
import { validatesQuantity } from '../helpers/orders';

test.describe('buy orders', { tag: '@orders' }, () => {
  validatesQuantity('buy');
});
test.describe('short sells', () => {
  validatesQuantity('short');
});
`,
    });
    const inventory = await scanProject(root);
    // The condition is worked out with the arguments of each call, and the state is set on the line of the call.
    expect(
      inventory.tests.map((test) => [
        test.fullName,
        test.lineStart,
        test.state,
        test.condition,
        test.stateLine,
        test.tags,
      ]),
    ).toEqual([
      ['buy orders > buy rejects a zero quantity', 5, 'active', null, null, ['@orders']],
      ['short sells > short rejects a zero quantity', 8, 'skip', null, 8, []],
    ]);
    expect(inventory.tests.map((test) => test.declaredAt)).toEqual([
      { relativeFilePath: 'helpers/orders.ts', lineStart: 6, columnStart: 3 },
      { relativeFilePath: 'helpers/orders.ts', lineStart: 6, columnStart: 3 },
    ]);
    expect(inventory.tests[1].comments).toEqual(['TRD-218 short sells need a borrow check first']);
    expect(inventory.tests[0].bodyHash).toBe(inventory.tests[1].bodyHash);
    expect(inventory.tests.every((test) => test.isInFunction && test.relativeFilePath === 'tests/orders.spec.ts')).toBe(
      true,
    );
    expect(inventory.diagnostics).toEqual([]);
  });

  it('warns at the call for the tests the helper registers from a describe in a function nothing calls', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'helpers/orders.ts': ORDERS_HELPERS,
      'tests/orders.spec.ts': `import { test } from '@playwright/test';
import { validatesQuantity } from '../helpers/orders';

const legacyOrderTests = () => {
  test.describe('buy orders', () => {
    validatesQuantity('buy');
  });
};
`,
    });
    const inventory = await scanProject(root);
    expect(inventory.tests.map((test) => [test.fullName, test.lineStart])).toEqual([
      ['buy orders > buy rejects a zero quantity', 6],
    ]);
    expect(inventory.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.lineStart])).toEqual([
      ['test-in-function', 6],
    ]);
    expect(inventory.diagnostics[0].message).toMatch(
      /^The test is registered by validatesQuantity\(\) in a function, and nothing in the file calls the function by name\./,
    );
  });

  it('finds the helper through barrels, default exports and renamed exports, and in nested helpers', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'fixtures/index.ts':
        "import { test as base } from '@playwright/test';\nexport const test = base.extend({ account: 'paper' });\n",
      'helpers/index.ts':
        "export * from './missing';\nexport * from './orders';\nexport { default as alertTests } from './alerts';\n",
      'helpers/orders.ts': `import { test } from '../fixtures';
import { watchlistTests as listTests } from './watchlist';

function quantityTests(side: string) {
  test(\`\${side} rejects a zero quantity\`, async ({ account }) => {});
}
const orderTests = (side: string) => {
  test.describe(\`\${side} orders\`, () => {
    quantityTests(side);
    listTests(side);
  });
};
export { orderTests as placesOrders };
`,
      'helpers/watchlist.ts':
        "import { test } from '@playwright/test';\nexport const watchlistTests = (side: string) => {\n  test(`adds the ${side} symbol to the watchlist`, async () => {});\n};\n",
      'helpers/alerts.ts':
        "import { test } from '@playwright/test';\nexport default function (symbol: string) {\n  test(`alerts on ${symbol}`, async () => {});\n}\n",
      'helpers/positions.ts': `import { test } from '@playwright/test';
const positionTests = (symbol: string) => {
  function closeTest(reason: string) {
    test(\`closes \${symbol} at \${reason}\`, async () => {});
  }
  closeTest('the stop-loss');
};
export default positionTests;
`,
      'tests/trading.spec.ts': `import { alertTests, placesOrders } from '../helpers';
import positionTests from '../helpers/positions';

placesOrders('buy');
alertTests('AAPL');
positionTests('MSFT');
`,
    });
    const inventory = await scanProject(root);
    expect(inventory.tests.map((test) => [test.fullName, test.lineStart, test.declaredAt?.relativeFilePath])).toEqual([
      ['buy orders > buy rejects a zero quantity', 4, 'helpers/orders.ts'],
      ['buy orders > adds the buy symbol to the watchlist', 4, 'helpers/watchlist.ts'],
      ['alerts on AAPL', 5, 'helpers/alerts.ts'],
      ['closes MSFT at the stop-loss', 6, 'helpers/positions.ts'],
    ]);
    expect(inventory.suites.map((suite) => [suite.title, suite.lineStart, suite.declaredAt])).toEqual([
      ['buy orders', 4, { relativeFilePath: 'helpers/orders.ts', lineStart: 8, columnStart: 3 }],
    ]);
    // Loading the barrel runs every module it re-exports from, so the missing one is in reach of every test.
    expect(
      inventory.diagnostics.map(({ code, relativeFilePath, message }) => [code, relativeFilePath, message]),
    ).toEqual([
      [
        'dependency-not-followed',
        'helpers/index.ts',
        "'./missing' could not be read, so dependencyHash doesn't cover it.",
      ],
    ]);
  });

  it('searches each barrel once for a helper, however many re-exports lead to it', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      ...barrels('helpers'),
      'helpers/index.ts': "export * from './layer-0-0';\nexport * from './orders';\n",
      'helpers/orders.ts': ORDERS_HELPERS,
      'tests/orders.spec.ts': `import { test } from '@playwright/test';
import { validatesQuantity } from '../helpers';

test.describe('buy orders', () => {
  validatesQuantity('buy');
});
`,
    });
    const inventory = await scanProject(root);
    expect(inventory.tests.map((test) => test.fullName)).toEqual(['buy orders > buy rejects a zero quantity']);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('reports what goes wrong in a helper at the call that walks it', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'helpers/venues.ts': `import { test } from '../fixtures/missing';
import { test as playwrightTest } from '@playwright/test';
import { VENUE } from './venues-list';

export function venueTests() {
  test('routes to the venue', async () => {});
  playwrightTest.describe(VENUE, () => {
    playwrightTest(VENUE, async () => {});
  });
}
`,
      'tests/routing.spec.ts': "import { venueTests } from '../helpers/venues';\n\nvenueTests();\nvenueTests();\n",
    });
    const inventory = await scanProject(root);
    expect(inventory.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.lineStart])).toEqual([
      ['dynamic-title', 3],
      ['dynamic-title', 3],
      ['unresolved-test-import', 3],
      ['dynamic-title', 4],
      ['dynamic-title', 4],
      // Where the helper's own imports can't be followed: in its file, not at the call.
      ['dependency-not-followed', 1],
      ['dependency-not-followed', 3],
    ]);
  });

  it('registers tests from a helper called directly on require and ignores a local require function', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'checks/ledger.cjs': `const {test} = require('@playwright/test');
        exports.settle = (side) => test(side + ' order settles', () => {});`,
      'tests/orders.spec.cjs': `require('../checks/ledger.cjs')['settle']('buy');`,
      'tests/account.spec.cjs': `function require() { return {settle() {}}; }
        require('../checks/ledger.cjs').settle('sell');`,
    });
    const inventory = await scan({ root, patterns: ['tests/*.spec.cjs'] });
    expect(
      inventory.tests.map((test) => [test.title, test.relativeFilePath, test.declaredAt?.relativeFilePath]),
    ).toEqual([['buy order settles', 'tests/orders.spec.cjs', 'checks/ledger.cjs']]);
  });

  it('collects Playwright tests registered by loading a local module once per spec', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/orders.spec.cjs': "require('./ledger.cjs');\nrequire('./ledger.cjs');\nrequire('./fees.cjs');",
      'tests/ledger.cjs': `require('./orders.spec.cjs');
        const {test}=require('@playwright/test');
        test('settles an order', () => { require('./never.cjs'); });`,
      'tests/fees.cjs': "const {test}=require('@playwright/test'); test('records a fee', () => {});",
      'tests/never.cjs': "const {test}=require('@playwright/test'); test('checks the pending balance', () => {});",
    });
    const inventory = await scan({ root, patterns: ['tests/*.spec.cjs'] });
    expect(
      inventory.tests.map((test) => [
        test.title,
        test.relativeFilePath,
        test.lineStart,
        test.declaredAt?.relativeFilePath,
      ]),
    ).toEqual([
      ['settles an order', 'tests/orders.spec.cjs', 1, 'tests/ledger.cjs'],
      ['records a fee', 'tests/orders.spec.cjs', 3, 'tests/fees.cjs'],
    ]);
  });

  it.each([
    ["import type {Fee} from './fees.cjs';", false],
    ["import {type Fee} from './fees.cjs';", false],
    ["export {type Fee} from './fees.cjs';", false],
    ["import {fee} from './fees.cjs';", false],
    ["import {fee} from './fees.cjs'; type Amount = typeof fee;", false],
    ["import {fee} from './fees.cjs'; const order = {fee: 2}; void order.fee;", false],
    ["import {fee} from './fees.cjs'; function amount(fee: number) {return fee;}", false],
    ["import {fee} from './fees.cjs'; void fee;", true],
    ["import {fee} from './fees.cjs'; export {fee};", true],
    ["import {} from './fees.cjs';", true],
    ["export {} from './fees.cjs';", true],
  ] as const)('loads Playwright registrations only through imports TypeScript retains: %s', async (source, loads) => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/orders.spec.ts': source,
      'tests/fees.cjs':
        "const {test}=require('@playwright/test'); exports.fee=2; test('charges the order fee', () => {});",
    });
    const { tests } = await scan({ root, patterns: ['tests/*.spec.ts'] });
    expect(tests.map((test) => test.title)).toEqual(loads ? ['charges the order fee'] : []);
  });

  it.each([
    ["import {fee} from './fees'; export const view = () => <fee/>;", false],
    ["import {fee} from './fees'; export const view = () => <div fee='2'/>;", false],
    ["import {fee} from './fees'; export const view = () => <div data-fee={fee}/>;", true],
    ["import {Fee} from './fees'; export const view = () => <Fee/>;", true],
    ["import * as fees from './fees'; export const view = () => <fees.Fee/>;", true],
    ["import {React} from './fees'; export const view = () => <></>;", true],
    ["/** Settlement amounts are in cents. */ import {React} from './fees'; export const view = () => <div/>;", true],
    ["/** @jsx desk.create */ import * as desk from './fees'; export const view = () => <div/>;", true],
    [
      "/** @jsx desk.create */ /** @jsxFrag desk.Fragment */ import {React} from './fees'; export const view = () => <div/>;",
      false,
    ],
  ] as const)('retains Playwright TSX imports used by the emitted JSX: %s', async (source, loads) => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/orders.spec.tsx': source,
      'tests/fees.ts':
        "import {test} from '@playwright/test'; export const fee=2, Fee=()=>null, React={}; test('charges the order fee', () => {});",
    });
    const { tests } = await scan({ root, patterns: ['tests/*.spec.tsx'] });
    expect(tests.map((test) => test.title)).toEqual(loads ? ['charges the order fee'] : []);
  });

  it('follows side-effect imports and re-exports that register Playwright tests during collection', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/orders.spec.mjs': "import './desk.mjs';\nimport './ledger.mjs';",
      'tests/desk.mjs': "export * from './ledger.mjs';",
      'tests/ledger.mjs': `import { test } from '@playwright/test';
        export const fee = 2;
        export const registerLater = () => test('checks a later order', () => {});
        test.describe('settlement desk', () => test('settles a sale', () => {}));`,
    });
    const inventory = await scan({ root, patterns: ['tests/*.spec.mjs'] });
    expect(inventory.tests.map((test) => [test.fullName, test.lineStart, test.declaredAt?.relativeFilePath])).toEqual([
      ['settlement desk > settles a sale', 1, 'tests/ledger.mjs'],
    ]);
  });

  it('follows a helper called as a member of the module, through a namespace import or require', async () => {
    const root = project({
      'package.json': JSON.stringify({ devDependencies: { mocha: '12.0.3' } }),
      'helpers/checks.mjs': `export function validatesQuantity(side) {
  it(\`\${side} rejects a zero quantity\`, () => {});
  it.skip(\`\${side} rejects a negative quantity\`, () => {});
}
`,
      'helpers/checks.cjs': `function validatesQuantity(side) {
  it(\`\${side} rejects a zero quantity\`, () => {});
}

module.exports = { validatesQuantity };
`,
      'test/orders.spec.mjs': `import * as checks from '../helpers/checks.mjs';

describe('buy orders', () => {
  checks.validatesQuantity('buy');
});
checks['validatesQuantity']('short');
`,
      'test/settlement.spec.js': `const checks = require('../helpers/checks.cjs');

describe('sell orders', () => {
  checks.validatesQuantity('sell');
  checks.missingHelper('sell');
});
`,
    });
    const inventory = await scan({ root, patterns: ['test/*.spec.*'], framework: 'mocha' });
    expect(inventory.tests.map((test) => [test.fullName, test.state, test.isInFunction])).toEqual([
      ['buy orders > buy rejects a zero quantity', 'active', true],
      ['buy orders > buy rejects a negative quantity', 'skip', true],
      ['short rejects a zero quantity', 'active', true],
      ['short rejects a negative quantity', 'skip', true],
      ['sell orders > sell rejects a zero quantity', 'active', true],
    ]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('binds a rest parameter to the arguments left, unless a spread argument hides some', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'helpers/settlement.ts': `import { test } from '@playwright/test';

export const settlesIn = (desk: string, ...cycles: string[]) => {
  cycles.forEach((cycle) => test(\`\${desk} settles \${cycle}\`, async () => {}));
};
`,
      'tests/settlement.spec.ts': `import { settlesIn } from '../helpers/settlement';

const LATER = ['T+3'];
settlesIn('equities', 'T+1', 'T+2');
settlesIn('bonds', ...LATER);
`,
    });
    const counted = await scanProject(root);
    expect(counted.tests.map((test) => [test.title, test.caseCount])).toEqual([
      ['`${desk} settles ${cycle}`', 2],
      ['`${desk} settles ${cycle}`', null],
    ]);
    const expanded = await scanProject(root, { expandCases: true });
    expect(expanded.tests.map((test) => test.title)).toEqual([
      'equities settles T+1',
      'equities settles T+2',
      '`${desk} settles ${cycle}`',
    ]);
  });

  it('leaves alone imports that are not local functions, and calls from test bodies', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'helpers/orders.ts': `${ORDERS_HELPERS}export const SIDES = ['buy'];
export default 'not a function';
export { SIDES as sides };
export const defaultSide = 'buy';
`,
      'helpers/cycle-a.ts': "export * from './cycle-b';\n",
      'helpers/cycle-b.ts': "export * from './cycle-a';\n",
      'helpers/broken.ts': 'export function = ;\n',
      'tests/orders.spec.ts': `import { test } from '@playwright/test';
import helperDefault, { sides, defaultSide, validatesQuantity } from '../helpers/orders';
import { cycled } from '../helpers/cycle-a';
import { broken } from '../helpers/broken';
import { formatQuote } from '@trading/quotes';

helperDefault();
sides();
defaultSide();
cycled();
broken();
formatQuote();
test('places an order', async () => {
  validatesQuantity('buy');
});
`,
    });
    const inventory = await scanProject(root);
    expect(inventory.tests.map((test) => test.title)).toEqual(['places an order']);
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      "'../helpers/broken' could not be parsed, so dependencyHash doesn't cover it.",
    ]);
  });

  it('follows a function to the test object or describe it returns, through barrels and default exports', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'fixtures/index.ts': `import { test as base } from '@playwright/test';
export const test = base.extend({ account: 'paper' });
export function onDesk(desk: string) {
  return desk === 'equities' ? test.describe.serial : test.describe;
}
`,
      'fixtures/broker.ts': `import { test as base } from '@playwright/test';
import { test } from './index';
export default (venue: string) => (venue === 'live' ? test : base);
`,
      'fixtures/all.ts': "export * from './index';\nexport { default as brokerTest } from './broker';\n",
      'tests/desk.spec.ts': `import { brokerTest, onDesk } from '../fixtures/all';
onDesk('equities')('equities desk', () => {
  brokerTest('live')('sends an order', async ({ account }) => {});
  const paperTest = brokerTest('paper');
  paperTest.skip('cancels an order', async ({ account }) => {});
});
`,
    });
    const inventory = await scanProject(root);
    expect(inventory.suites.map((suite) => [suite.title, suite.isSerial])).toEqual([['equities desk', false]]);
    expect(inventory.tests.map((test) => [test.fullName, test.state, test.lineStart])).toEqual([
      ['equities desk > sends an order', 'active', 3],
      ['equities desk > cancels an order', 'skip', 5],
    ]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('follows a function to the Vitest test function it returns, with what every value has', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'src/shared/node.ts': `import { it } from 'vitest';
export const onNode = (major: number) => {
  if (!process.versions.node) {
    return it.concurrent.skip;
  }
  return Number(process.versions.node.split('.')[0]) < major ? it.concurrent.skip : it.concurrent;
};
`,
      'src/quotes.test.ts': `import { describe } from 'vitest';
import { onNode } from './shared/node';
describe('quotes', () => {
  onNode(22)('reads the order book', () => {});
});
`,
    });
    const inventory = await scan({ root, patterns: ['src/*.test.ts'], framework: 'vitest' });
    expect(onlyTest(inventory)).toMatchObject({ fullName: 'quotes > reads the order book', isParallel: true });
    expect(inventory.diagnostics).toEqual([]);
  });

  it('follows helpers in Vitest suites too, and not without a reader in scanSource', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'src/shared/fee-tests.ts':
        "import { it } from 'vitest';\nexport function feeTests(venue: string) {\n  it(`charges the ${venue} fee`, () => {});\n}\n",
      'src/fees.test.ts':
        "import { describe } from 'vitest';\nimport { feeTests } from './shared/fee-tests';\ndescribe('fees', () => feeTests('NASDAQ'));\n",
    });
    const inventory = await scan({ root, patterns: ['src/*.test.ts'], framework: 'vitest' });
    expect(onlyTest(inventory)).toMatchObject({
      fullName: 'fees > charges the NASDAQ fee',
      lineStart: 3,
      declaredAt: { relativeFilePath: 'src/shared/fee-tests.ts', lineStart: 3, columnStart: 3 },
    });
    const source = scanSource({
      code: "import { describe } from 'vitest';\nimport { feeTests } from './shared/fee-tests';\ndescribe('fees', () => feeTests('NASDAQ'));\n",
      relativeFilePath: 'src/fees.test.ts',
      framework: 'vitest',
    });
    expect(source.tests).toEqual([]);
  });

  it("passes a describe's skip option down to the tests a helper registers in it, imported or not", async () => {
    const settlementTests = `function settlementTests(currency: string) {
  test(\`settles in \${currency}\`, () => {});
  test.todo(\`nets \${currency} payments\`);
}`;
    const root = project({
      'package.json': VITEST_PACKAGE,
      'src/shared/clearing.ts': `import { describe, test } from 'vitest';

export function clearingTests(venue: string) {
  test(\`clears through \${venue}\`, () => {});
  test.todo(\`reconciles \${venue} fills\`);
  describe.todo(\`\${venue} breaks\`, () => {
    test('flags a missing fill', () => {});
  });
}
`,
      'src/crypto.test.ts': `import { describe, test } from 'vitest';
import { clearingTests } from './shared/clearing';

${settlementTests}
describe('crypto desk', { skip: true }, () => {
  settlementTests('USDC');
  clearingTests('Coinbase');
});
describe('fx desk', () => {
  settlementTests('EUR');
});
`,
      // Its .only beats the describe's own skip, but the tests the helpers register get the option and are skipped.
      'src/rates.test.ts': `import { describe, test } from 'vitest';
import { clearingTests } from './shared/clearing';

${settlementTests}
describe.only('rates desk', { skip: true }, () => {
  settlementTests('USD');
  clearingTests('DTCC');
});
`,
    });
    const inventory = await scan({ root, patterns: ['src/*.test.ts'], framework: 'vitest' });
    expect(inventory.tests.map((test) => [test.fullName, test.state, test.stateSource, test.stateLine])).toEqual([
      ['crypto desk > settles in USDC', 'skip', 'suite', 8],
      ['crypto desk > nets USDC payments', 'skip', 'suite', 8],
      ['crypto desk > clears through Coinbase', 'skip', 'suite', 8],
      ['crypto desk > reconciles Coinbase fills', 'skip', 'suite', 8],
      ['crypto desk > Coinbase breaks > flags a missing fill', 'skip', 'suite', 8],
      ['fx desk > settles in EUR', 'active', null, null],
      ['fx desk > nets EUR payments', 'todo', 'test', 6],
      ['rates desk > settles in USD', 'skip', 'test', 8],
      ['rates desk > nets USD payments', 'skip', 'test', 8],
      ['rates desk > clears through DTCC', 'skip', 'test', 8],
      ['rates desk > reconciles DTCC fills', 'skip', 'test', 8],
      ['rates desk > DTCC breaks > flags a missing fill', 'skip', 'suite', 8],
    ]);
    // A .only, which Vitest fails in CI, where allowOnly is off by default.
    expect(inventory.diagnostics.map((item) => item.code)).toEqual(['forbidden-only']);
  });
});

describe('scan on every operating system', () => {
  const desk = "test.describe('Zürich desk', () => {\n  test('fills a CHF order', async () => {});\n});\n";

  it('reads paths with spaces and letters outside ASCII, a byte order mark and Windows line endings', async () => {
    const plain = await scanProject(
      project({ 'package.json': PLAYWRIGHT_PACKAGE, 'tests/trading desk/zürich orders.spec.ts': SPEC + desk }),
    );
    const windows = await scanProject(
      project({
        'package.json': PLAYWRIGHT_PACKAGE,
        'tests/trading desk/zürich orders.spec.ts': `﻿${SPEC}${desk}`.replaceAll('\n', '\r\n'),
      }),
    );
    expect(
      windows.tests.map((test) => [test.relativeFilePath, test.fileName, test.lineStart, test.columnStart]),
    ).toEqual([
      ['tests/trading desk/zürich orders.spec.ts', 'zürich orders.spec.ts', 2, 1],
      ['tests/trading desk/zürich orders.spec.ts', 'zürich orders.spec.ts', 4, 3],
    ]);
    expect(windows.tests).toEqual(plain.tests);
    expect(windows.suites).toEqual(plain.suites);
  });

  it('reads \\ in a pattern as an escape outside Windows', async () => {
    const root = project({ 'package.json': PLAYWRIGHT_PACKAGE, 'tests/[legacy]/fills.spec.ts': SPEC });
    const found = await findFiles(root, ['tests/\\[legacy\\]/*.spec.ts'], [], 'playwright', 'linux');
    expect(found.files.map((file) => file.relativeFilePath)).toEqual(['tests/[legacy]/fills.spec.ts']);
  });

  it('reads \\ in a pattern as a separator on Windows', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/orders/fills.spec.ts': SPEC,
      'tests/legacy/fills.spec.ts': SPEC,
    });
    const found = await findFiles(root, ['tests\\**\\*.spec.ts'], ['tests\\legacy\\**'], 'playwright', 'win32');
    expect(found.files.map((file) => file.relativeFilePath)).toEqual(['tests/orders/fills.spec.ts']);
  });

  it.each([
    ['win32', 'tests\\orders\\**\\*.spec.ts', 'tests/orders/**/*.spec.ts'],
    ['linux', 'tests/\\[legacy\\]/*.spec.ts', 'tests/\\[legacy\\]/*.spec.ts'],
    ['darwin', 'tests/\\[legacy\\]/*.spec.ts', 'tests/\\[legacy\\]/*.spec.ts'],
  ] as const)('normalizes patterns for %s', (platform, pattern, normalized) => {
    expect(normalizePattern(pattern, platform)).toBe(normalized);
  });
});

describe('scan and symbolic links', () => {
  it('leaves out linked files for Playwright with a warning, and reads them once for Vitest', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/orders.spec.ts': SPEC,
      'shared/alerts.spec.ts': SPEC,
      'tests/orders.test.ts': "import { test } from 'vitest';\ntest('fills', () => {});\n",
    });
    symlinkSync(path.join(root, 'shared/alerts.spec.ts'), path.join(root, 'tests/alerts.spec.ts'));
    symlinkSync(path.join(root, 'tests/orders.test.ts'), path.join(root, 'tests/orders-copy.test.ts'));
    symlinkSync(path.join(root, 'tests/orders.test.ts'), path.join(root, 'tests/z-orders.test.ts'));
    const playwright = await scanProject(root);
    expect(playwright.tests.map((test) => test.relativeFilePath)).toEqual(['tests/orders.spec.ts']);
    expect(playwright.diagnostics).toMatchObject([
      { code: 'symlink-ignored', level: 'warning', relativeFilePath: 'tests/alerts.spec.ts', lineStart: null },
    ]);
    const vitest = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest', frameworkVersion: '5.0.3' });
    // Read once, from the file's own path, though the link sorts first.
    expect(vitest.tests.map((test) => test.relativeFilePath)).toEqual(['tests/orders.test.ts']);
  });

  function linkedProject(extension: string): string {
    const root = project({
      [`shared/fees.test.${extension}`]: '',
      [`tests/orders.test.${extension}`]: '',
      [`tests/settlement.test.${extension}`]: '',
    });
    symlinkSync(path.join(root, 'shared'), path.join(root, 'tests/linked'), 'junction');
    symlinkSync(path.join(root, `shared/fees.test.${extension}`), path.join(root, `tests/fees.test.${extension}`));
    return root;
  }

  async function found(root: string, patterns: string[], framework: Framework) {
    const { files, diagnostics } = await findFiles(root, patterns, [], framework);
    return {
      files: files.map((file) => file.relativeFilePath),
      ignored: diagnostics.map((diagnostic) => `${diagnostic.relativeFilePath}: ${diagnostic.message}`),
    };
  }

  it('reads linked files once for Jasmine, as Vitest does (TI-93)', async () => {
    const root = linkedProject('js');
    expect(await found(root, ['tests/**/*.test.js'], 'jasmine')).toEqual({
      files: ['tests/fees.test.js', 'tests/orders.test.js', 'tests/settlement.test.js'],
      ignored: [],
    });
  });

  it('reads linked files once for Bun, by their own path, as Bun reports them (TI-93)', async () => {
    const root = linkedProject('ts');
    const outside = project({ 'quotes.test.ts': '' });
    symlinkSync(path.join(outside, 'quotes.test.ts'), path.join(root, 'tests/quotes.test.ts'));
    expect(await found(root, ['tests/**/*.test.ts'], 'bun')).toEqual({
      // A file outside the project keeps the link's path, as output paths never leave the root.
      files: ['shared/fees.test.ts', 'tests/orders.test.ts', 'tests/quotes.test.ts', 'tests/settlement.test.ts'],
      ignored: [],
    });
  });

  it('reads a linked file for node:test, twice when its own path matches too, but not a linked folder a wildcard reaches (TI-93)', async () => {
    const root = linkedProject('mjs');
    expect(await found(root, ['**/*.test.mjs'], 'node')).toEqual({
      files: ['shared/fees.test.mjs', 'tests/fees.test.mjs', 'tests/orders.test.mjs', 'tests/settlement.test.mjs'],
      ignored: [
        'tests/linked/fees.test.mjs: The file is in a linked folder, which a wildcard in a node:test pattern does not enter.',
      ],
    });
    expect(await found(root, ['tests/linked/*.test.mjs'], 'node')).toEqual({
      files: ['tests/linked/fees.test.mjs'],
      ignored: [],
    });
    expect(await found(root, ['tests/*/fees.test.mjs'], 'node')).toEqual({
      files: [],
      ignored: [
        'tests/linked/fees.test.mjs: The file is in a linked folder, which a wildcard in a node:test pattern does not enter.',
      ],
    });
  });

  it.each([
    ['cypress', 'Cypress'],
    ['webdriverio', 'WebdriverIO'],
  ] as const)('names %s when it leaves out a linked file (TI-93)', async (framework, name) => {
    const root = linkedProject('js');
    expect(await found(root, ['tests/*.test.js'], framework)).toEqual({
      files: ['tests/orders.test.js', 'tests/settlement.test.js'],
      ignored: [
        `tests/fees.test.js: The file is reached through a symbolic link, which the scan does not follow for ${name}.`,
      ],
    });
  });
});

describe('scanSource reads a test function chosen in place', () => {
  it.each([
    ['vitest', "import { describe, test } from 'vitest';", 'test', 'test.skip'],
    ['jest', '', 'test', 'test.skip'],
    ['mocha', '', 'it', 'it.skip'],
    ['jasmine', '', 'it', 'xit'],
    ['cypress', '', 'it', 'it.skip'],
    ['webdriverio', '', 'it', 'it.skip'],
    ['node', "import { describe, test } from 'node:test';", 'test', 'test.skip'],
    ['bun', "import { describe, test } from 'bun:test';", 'test', 'test.skip'],
  ] as const)(
    'for %s, as in (process.env.CI ? it.skip : it)(...), with what both choices share',
    (framework, header, plain, skipped) => {
      const code = `${header}
describe('fills', () => {
  (process.env.CI ? ${skipped} : ${plain})('books a partial fill', () => {});
  (process.env.CI && ${skipped} || ${plain})('books a full fill', () => {});
  ((${skipped}))('books a late fill', () => {});
});
`;
      const inventory = scanSource({ code, relativeFilePath: 'tests/fills.test.ts', framework });
      expect(inventory.tests.map((test) => [test.fullName, test.state])).toEqual([
        ['fills > books a partial fill', 'active'],
        ['fills > books a full fill', 'active'],
        ['fills > books a late fill', 'skip'],
      ]);
      expect(inventory.diagnostics).toEqual([]);
    },
  );
});

describe('scan reads the framework version', () => {
  it.each([
    ['the installed package', { 'node_modules/@playwright/test/package.json': '{"version":"1.57.0"}' }, '1.57.0'],
    [
      'package-lock.json',
      { 'package-lock.json': JSON.stringify({ packages: { 'node_modules/@playwright/test': { version: '1.50.1' } } }) },
      '1.50.1',
    ],
    [
      'an old package-lock.json',
      { 'package-lock.json': JSON.stringify({ dependencies: { '@playwright/test': { version: '1.49.0' } } }) },
      '1.49.0',
    ],
    [
      'pnpm-lock.yaml',
      { 'pnpm-lock.yaml': "packages:\n\n  '@playwright/test@1.60.0':\n    resolution: {}\n" },
      '1.60.0',
    ],
    ['yarn.lock', { 'yarn.lock': '"@playwright/test@npm:^1.42.0":\n  version: 1.42.1\n' }, '1.42.1'],
    ['a classic yarn.lock', { 'yarn.lock': '"@playwright/test@^1.43.0":\n  version "1.43.1"\n' }, '1.43.1'],
    [
      'the range in package.json',
      { 'package.json': JSON.stringify({ peerDependencies: { '@playwright/test': '>=1.45' } }) },
      '1.45',
    ],
  ])('from %s', async (_, files, version) => {
    const root = project({ 'tests/a.spec.ts': SPEC, ...files });
    expect((await scanProject(root)).frameworkVersion).toBe(version);
  });

  it.each([
    [
      'bun.lock',
      { 'bun.lock': '{\n  "packages": {\n    "@playwright/test": ["@playwright/test@1.61.2", "", {}],\n  }\n}\n' },
      '1.61.2',
    ],
    [
      'yarn.lock with Windows line endings',
      { 'yarn.lock': '"@playwright/test@^1.43.0":\r\n  version "1.43.1"\r\n' },
      '1.43.1',
    ],
  ])('from %s', async (_, files, version) => {
    const root = project({ 'tests/a.spec.ts': SPEC, ...files });
    expect((await scanProject(root)).frameworkVersion).toBe(version);
  });

  it('from a lockfile or package.json in a folder above the root, as in a monorepo', async () => {
    const locked = project({
      'pnpm-lock.yaml': "packages:\n\n  '@playwright/test@1.60.0':\n    resolution: {}\n",
      'apps/web/package.json': JSON.stringify({ devDependencies: { '@playwright/test': 'catalog:' } }),
      'apps/web/tests/a.spec.ts': SPEC,
    });
    const inventory = await scanProject(path.join(locked, 'apps/web'));
    expect(inventory.frameworkVersion).toBe('1.60.0');
    expect(inventory.diagnostics).toEqual([]);
    const declared = project({
      'package.json': JSON.stringify({ devDependencies: { '@playwright/test': '=1.63.0' } }),
      'apps/web/tests/a.spec.ts': SPEC,
    });
    expect((await scanProject(path.join(declared, 'apps/web'))).frameworkVersion).toBe('1.63.0');
  });

  it('applies the newest rules of the major when only a range is known, with a warning', async () => {
    const root = project({
      'package.json': JSON.stringify({ devDependencies: { '@playwright/test': '^1.50.0' } }),
      'tests/a.spec.ts':
        "import { test } from '@playwright/test';\ntest('edits the settings', { lock: 'user-settings' }, async () => {});\n",
    });
    const inventory = await scanProject(root);
    expect(inventory.frameworkVersion).toBe('1.50.0');
    // `lock` came in Playwright 1.63, so it is read only with the newest rules of 1.x.
    expect(onlyTest(inventory).locks).toEqual(['user-settings']);
    expect(inventory.diagnostics).toMatchObject([
      {
        code: 'approximate-framework-version',
        level: 'warning',
        relativeFilePath: 'package.json',
        message: 'Only the range "^1.50.0" was found for Playwright, so the rules of the newest 1.x release apply.',
      },
    ]);
  });

  it('treats a range that starts below the oldest supported version as approximate, when its major is supported', async () => {
    const supported = project({
      'package.json': JSON.stringify({ devDependencies: { '@playwright/test': '^1.40.0' } }),
      'tests/a.spec.ts': SPEC,
    });
    expect((await scanProject(supported)).diagnostics).toMatchObject([
      {
        code: 'approximate-framework-version',
        message: 'Only the range "^1.40.0" was found for Playwright, so the rules of the newest 1.x release apply.',
      },
    ]);
    const old = project({
      'package.json': JSON.stringify({ devDependencies: { vitest: '^0.34.0' } }),
      'tests/fees.test.ts': "import { test } from 'vitest';\ntest('charges the minimum fee', () => {});\n",
    });
    const inventory = await scanProject(old, { patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.diagnostics).toMatchObject([
      {
        code: 'unsupported-framework-version',
        message: 'Vitest 0.34.0 is older than 1.0, the oldest supported version; the results follow 1.0.',
      },
    ]);
  });

  it('from the shallowest package below the root that declares it and holds scanned files, when the root and above have none', async () => {
    const root = project({
      'package.json': JSON.stringify({ name: 'trading-desk', private: true }),
      'node_modules/vitest-plugin-broker/package.json': JSON.stringify({ peerDependencies: { vitest: '^5.0.0' } }),
      'packages/desk/package.json': JSON.stringify({
        devDependencies: { vitest: '^3.2.4', '@playwright/test': '^1.52.0' },
      }),
      'packages/desk/yarn.lock': '"vitest@npm:^3.2.4":\n  version: 3.2.4\n',
      'packages/risk/package.json': JSON.stringify({ devDependencies: { vitest: '^5.0.0' } }),
      'packages/desk/sandbox/package.json': JSON.stringify({ devDependencies: { vitest: '^5.0.0' } }),
      'packages/desk/tests/stories.test.ts': `import { test, vi } from 'vitest';
test('loads the stored orders', () => {
  vi.mock('../stores/orders');
});
`,
      'packages/desk/stores/orders.ts': 'export const orders = [];\n',
      'packages/desk/tests/a.spec.ts': SPEC,
      'packages/risk/tests/limits.test.ts':
        "import { test } from 'vitest';\ntest('caps the position size', () => {});\n",
    });
    const vitest = await scan({ root, patterns: ['packages/desk/tests/*.test.ts'], framework: 'vitest' });
    expect(vitest.frameworkVersion).toBe('3.2.4');
    // `vi.mock` inside a test fails only from Vitest 5.
    expect(vitest.tests.map((test) => test.state)).toEqual(['active']);
    expect(vitest.diagnostics).toEqual([]);
    const playwright = await scan({ root, patterns: ['packages/desk/tests/*.spec.ts'], framework: 'playwright' });
    expect(playwright.frameworkVersion).toBe('1.52.0');
    expect(playwright.diagnostics).toMatchObject([
      { code: 'approximate-framework-version', relativeFilePath: 'packages/desk/package.json' },
    ]);
    const risk = await scan({ root, patterns: ['packages/risk/tests/*.test.ts'], framework: 'vitest' });
    expect(risk.frameworkVersion).toBe('5.0.0');
  });

  it('from node_modules in a folder above the root, as in a monorepo', async () => {
    const root = project({
      'node_modules/@playwright/test/package.json': '{"version":"1.63.0"}',
      'apps/web/tests/a.spec.ts': SPEC,
    });
    expect((await scanProject(path.join(root, 'apps/web'))).frameworkVersion).toBe('1.63.0');
  });

  it('prefers the version given as an option', async () => {
    const root = project({ 'package.json': PLAYWRIGHT_PACKAGE, 'tests/a.spec.ts': SPEC });
    expect((await scanProject(root, { frameworkVersion: 'v1.50.0' })).frameworkVersion).toBe('1.50.0');
  });

  it('warns when the version is unknown and applies the newest rules', async () => {
    const root = project({
      'package.json': JSON.stringify({ devDependencies: { '@playwright/test': 'latest' } }),
      'package-lock.json': '{ broken',
      'tests/a.spec.ts':
        "import { test } from '@playwright/test';\ntest.fail.only('exports trades', async () => {});\n",
    });
    const inventory = await scanProject(root);
    expect(inventory.frameworkVersion).toBeNull();
    expect(inventory.diagnostics).toMatchObject([
      { code: 'unknown-framework-version', level: 'warning', relativeFilePath: 'package.json', lineStart: null },
    ]);
    expect(inventory.tests).toHaveLength(1);
  });

  it('warns about a version older than the oldest supported one, where it was read', async () => {
    const root = project({ 'node_modules/vitest/package.json': '{"version":"0.34.6"}', 'tests/a.test.ts': '' });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.diagnostics.map((diagnostic) => [diagnostic.relativeFilePath, diagnostic.message])).toEqual([
      [
        'node_modules/vitest/package.json',
        'Vitest 0.34.6 is older than 1.0, the oldest supported version; the results follow 1.0.',
      ],
    ]);
    const given = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest', frameworkVersion: '0.34.0' });
    expect(given.diagnostics.map((diagnostic) => diagnostic.relativeFilePath)).toEqual(['.']);
    const current = project({ 'node_modules/vitest/package.json': '{"version":"1.0.0"}', 'tests/a.test.ts': '' });
    expect((await scan({ root: current, patterns: ['tests/*.test.ts'], framework: 'vitest' })).diagnostics).toEqual([]);
  });
});

describe('scan checks that Vitest globals are turned on', () => {
  const GLOBAL_TEST = "describe('fees', () => {\n  it('charges the minimum', () => {});\n});\n";

  it('warns once when a file uses globals and no config turns them on', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.config.ts': "export default { test: { globals: false, environment: 'node' } };\n",
      'tsconfig.json': '{ "compilerOptions": { "types": ["node"] } }',
      'tests/a.test.ts': GLOBAL_TEST,
      'tests/b.test.ts': GLOBAL_TEST,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.tests).toHaveLength(2);
    expect(inventory.diagnostics).toMatchObject([{ code: 'globals-not-enabled', relativeFilePath: 'tests/a.test.ts' }]);
  });

  it('reads the config of each package in a monorepo, up to the root', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'packages/orders/vitest.config.ts': 'export default defineConfig({ test: { globals: true } });\n',
      'packages/orders/src/fees.test.ts': GLOBAL_TEST,
      'packages/orders/src/routing.test.ts': GLOBAL_TEST,
      'packages/quotes/src/feed.test.ts': GLOBAL_TEST,
    });
    const inventory = await scan({ root, patterns: ['packages/*/src/*.test.ts'], framework: 'vitest' });
    expect(inventory.diagnostics).toMatchObject([
      { code: 'globals-not-enabled', relativeFilePath: 'packages/quotes/src/feed.test.ts' },
    ]);
  });

  it('stops at the top of the file system for a file outside the root', async () => {
    const workspace = project({ 'app/package.json': VITEST_PACKAGE, 'shared/fees.test.ts': GLOBAL_TEST });
    const root = path.join(workspace, 'app');
    const inventory = await scan({ root, patterns: ['../shared/*.test.ts'], framework: 'vitest' });
    expect(inventory.diagnostics).toMatchObject([
      { code: 'globals-not-enabled', relativeFilePath: '../shared/fees.test.ts' },
    ]);
  });

  it.each([
    ['vitest.config.ts', 'export default defineConfig({ test: { globals: true } });\n'],
    ['vite.config.mjs', "export default { test: { 'globals': true } };\n"],
    ['tsconfig.json', '{ "compilerOptions": { "types": ["vitest/globals"] } }'],
    ['tsconfig.test.json', '{ "compilerOptions": { "types": ["vitest/globals", "node"] } }'],
  ])('accepts globals turned on in %s', async (name, content) => {
    const root = project({ 'package.json': VITEST_PACKAGE, [name]: content, 'tests/a.test.ts': GLOBAL_TEST });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.diagnostics).toEqual([]);
  });

  it.each([
    [
      'mergeConfig',
      "export default mergeConfig(\n  { test: { css: false, environment: 'jsdom', globals: false } },\n  { test: { css: { include: ['src/**/*.module.css'] }, environment: 'node', globals: true } },\n);\n",
    ],
    [
      'projects joined by mergeConfig',
      "export default mergeConfig(\n  { test: { projects: [{ test: { name: 'unit', include: ['src/**/*.test.ts'] } }] } },\n  { test: { projects: [{ test: { name: 'browser', globals: true } }] } },\n);\n",
    ],
    ['a function', 'export default defineConfig(({ mode }) => ({ mode, test: { globals: true } }));\n'],
    [
      'an async function',
      'export default defineConfig(async () => {\n  const plugins = [];\n  return { plugins, test: { globals: true } };\n});\n',
    ],
    ['constants', 'const test = { globals: true };\nconst config = { test };\nexport default config;\n'],
    [
      'a spread of a member',
      'const shared = { test: { globals: true } };\nexport default { test: { ...shared.test } };\n',
    ],
    [
      'a constant picked by a computed key',
      "const MODE = 'ci';\nconst MODES = { ci: { globals: true, include: ['tests/**/*.test.ts'] } };\nexport default { test: MODES[MODE] };\n",
    ],
    [
      'a spread of a project list',
      "const BROWSER_PROJECTS = [{ test: { name: 'browser', globals: true } }];\nexport default { test: { projects: [...BROWSER_PROJECTS, { test: { name: 'unit' } }] } };\n",
    ],
    [
      'a project written in the config',
      "export default defineConfig({ test: { projects: [{ extends: true, test: { name: 'unit', globals: true } }] } });\n",
    ],
  ])('reads test.globals through %s', async (_, content) => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.config.ts': content,
      'tests/a.test.ts': GLOBAL_TEST,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.diagnostics).toEqual([]);
  });

  it.each([
    ['module.exports = { test: { globals: true } };\n'],
    [
      "const { defineConfig, mergeConfig } = require('vitest/config');\nmodule.exports = defineConfig({ test: { globals: true } });\n",
    ],
  ])('reads test.globals from module.exports in a CommonJS config: %s', async (content) => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.config.cjs': content,
      'tests/a.test.ts': GLOBAL_TEST,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.diagnostics).toEqual([]);
  });

  it.each([
    [
      'a defineConfig taken from a local file with require',
      "const { defineConfig } = require('./config-helpers');\nmodule.exports = defineConfig({ test: { globals: true } });\n",
      'defineConfig({ test: { globals: true } })',
    ],
    [
      'a defineConfig from a package renamed with require',
      "const { defineConfig: define } = require('vitest/config');\nconst { mergeConfig } = require('vitest/config');\nmodule.exports = define({ test: { globals: true } });\n",
      null,
    ],
  ])('reads %s', async (_, content, unknownSource) => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.config.cjs': content,
      'tests/a.test.ts': GLOBAL_TEST,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    // The config's own imports that can't be read are also dependencyHash warnings, tested with it.
    const read = inventory.diagnostics.filter((diagnostic) => diagnostic.code !== 'dependency-not-followed');
    expect(read.map((diagnostic) => diagnostic.source)).toEqual(unknownSource === null ? [] : [unknownSource]);
  });

  it.each([
    ['let config = { test: { globals: true } };\nexport { config as default };\n', 'export { config as default };'],
    [
      "export { default } from '@trading/broker-kit/vitest';\nexport const DESKS = ['equities', 'fx'];\n",
      "export { default } from '@trading/broker-kit/vitest';",
    ],
  ])('warns at the export it cannot follow in %j', async (content, source) => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.config.ts': content,
      'tests/a.test.ts': GLOBAL_TEST,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(
      inventory.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.lineStart, diagnostic.source]),
    ).toEqual([['config-value-unknown', content.split('\n').findIndex((line) => line === source) + 1, source]]);
  });

  it.each([
    [
      'a spread whose test key replaces the one it spreads',
      {
        'vitest.config.ts':
          "const shared = { test: { globals: true } };\nexport default { ...shared, test: { environment: 'node' } };\n",
      },
    ],
    ['globals outside test', { 'vitest.config.ts': 'export default defineConfig({ define: { globals: true } });\n' }],
    [
      'a vite.config next to the vitest.config Vitest picks',
      {
        'vite.config.ts': 'export default { test: { globals: true } };\n',
        'vitest.config.ts': "export default { test: { environment: 'node' } };\n",
      },
    ],
    [
      'a config in a folder above the nearest one',
      {
        'vitest.config.ts': "export default { test: { globals: true, projects: ['tests'] } };\n",
        'tests/vitest.config.ts': "export default { test: { name: 'unit' } };\n",
      },
    ],
  ])('warns when only %s turns globals on, which Vitest does not read for the file', async (_, configs) => {
    const root = project({ 'package.json': VITEST_PACKAGE, ...configs, 'tests/a.test.ts': GLOBAL_TEST });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['globals-not-enabled']);
  });

  it('warns when a config that names project folders turns globals on in none of them', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.config.ts': "export default defineConfig({ test: { projects: ['packages/*'] } });\n",
      'packages/quotes/src/feed.test.ts': GLOBAL_TEST,
    });
    const inventory = await scan({ root, patterns: ['packages/*/src/*.test.ts'], framework: 'vitest' });
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['globals-not-enabled']);
  });

  it('reads test.globals from a shared config through barrels, renamed exports and a re-exported default', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'config/index.ts': "export * from './playwright';\nexport * from './vitest';\n",
      'config/playwright.ts': 'export const e2eDefaults = { retries: 2 };\n',
      'config/vitest.ts':
        'const unitDefaults = { test: { globals: true } };\nexport { unitDefaults as sharedVitest };\n',
      'config/default.ts': "export { sharedVitest as default } from './index';\n",
      'vitest.config.ts':
        "import shared from './config/default';\nexport default mergeConfig(shared, { test: { environment: 'node' } });\n",
      'tests/a.test.ts': GLOBAL_TEST,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.configs).toEqual([
      {
        relativeFilePath: 'vitest.config.ts',
        extends: ['config/default.ts', 'config/index.ts', 'config/playwright.ts', 'config/vitest.ts'],
        projects: [{ name: '', testDir: '.', dependencies: [], recording: null }],
      },
    ]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it.each([
    ['does not export it', 'export const sharedTest = { globals: true };\n'],
    ['has a syntax error', 'export const sharedConfig = { test: { globals: true };\n'],
  ])('warns about a setting imported from a module that %s, at the import', async (_, shared) => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.shared.ts': shared,
      'vitest.config.ts':
        "import { sharedConfig } from './vitest.shared';\nexport default mergeConfig(sharedConfig, { test: {} });\n",
      'tests/a.test.ts': GLOBAL_TEST,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(
      inventory.diagnostics
        // The config's own imports that can't be read are also dependencyHash warnings, tested with it.
        .filter((diagnostic) => diagnostic.code !== 'dependency-not-followed')
        .map((diagnostic) => [diagnostic.code, diagnostic.relativeFilePath, diagnostic.source]),
    ).toEqual([['config-value-unknown', 'vitest.config.ts', 'sharedConfig']]);
  });

  it('names the config the file uses when it does not turn globals on', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'packages/quotes/vitest.config.ts': "export default { test: { environment: 'node' } };\n",
      'packages/quotes/src/feed.test.ts': GLOBAL_TEST,
    });
    const inventory = await scan({ root, patterns: ['packages/*/src/*.test.ts'], framework: 'vitest' });
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      "The file uses Vitest's global test functions, but packages/quotes/vitest.config.ts doesn't set test.globals to true for it and no tsconfig has vitest/globals in its types.",
    ]);
  });

  it('warns about a test.globals it cannot work out, where it is written, and takes globals to be on', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.shared.ts': "export default { test: { globals: process.env.VITEST_GLOBALS === 'on' } };\n",
      'vitest.config.ts': "import shared from './vitest.shared';\nexport default mergeConfig(shared, { test: {} });\n",
      'tests/a.test.ts': GLOBAL_TEST,
      'tests/b.test.ts': GLOBAL_TEST,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.diagnostics).toEqual([
      {
        code: 'config-value-unknown',
        level: 'warning',
        message:
          "The config's test.globals could not be worked out without running the config, so files that use Vitest's global test functions are taken to have them.",
        relativeFilePath: 'vitest.shared.ts',
        lineStart: 1,
        columnStart: 35,
        testId: null,
        source: "process.env.VITEST_GLOBALS === 'on'",
      },
    ]);
  });

  it.each([
    [
      'a spread of an installed package',
      "import { brokerDefaults } from '@trading/broker-kit';\nexport default defineConfig({ test: { ...brokerDefaults, environment: 'node' } });\n",
      'test.projects',
      'brokerDefaults',
    ],
    [
      'a function with more than one return',
      "export default defineConfig(({ mode }) => {\n  if (mode === 'ci') return { test: { globals: true } };\n  return {};\n});\n",
      'test.projects',
      "({ mode }) => { if (mode === 'ci') return { test: { globals: true } }; return {}; }",
    ],
    [
      'projects built at run time',
      "const DESKS = ['equities', 'fx'];\nexport default { test: { projects: DESKS.map((desk) => ({ test: { name: desk } })) } };\n",
      'test.projects',
      'DESKS.map((desk) => ({ test: { name: desk } }))',
    ],
    [
      'a project from an installed package',
      "import { unitProject } from '@trading/broker-kit';\nexport default { test: { projects: [unitProject] } };\n",
      'test.projects',
      'unitProject',
    ],
    [
      'projects spread from an installed package',
      "import { brokerProjects } from '@trading/broker-kit';\nexport default { test: { projects: [...brokerProjects] } };\n",
      'test.projects',
      '...brokerProjects',
    ],
    [
      'a project list with an empty slot',
      "export default { test: { projects: [{ test: { name: 'unit' } }, , { test: { name: 'browser' } }] } };\n",
      'test.projects',
      "[{ test: { name: 'unit' } }, , { test: { name: 'browser' } }]",
    ],
    [
      'a setting read from the environment',
      'export default defineConfig({ test: { globals: process.env.VITEST_GLOBALS } });\n',
      'test.globals',
      'process.env.VITEST_GLOBALS',
    ],
    [
      'a condition in a spread that may turn it off',
      'export default { test: { globals: true, ...(process.env.CI ? { globals: false } : {}) } };\n',
      'test.globals',
      'process.env.CI ? { globals: false } : {}',
    ],
    [
      'a condition in a spread that may take settings from an installed package',
      "import { ciDefaults } from '@trading/broker-kit';\nexport default { test: { globals: true, ...(process.env.CI ? ciDefaults : {}) } };\n",
      'test.projects',
      'process.env.CI ? ciDefaults : {}',
    ],
    [
      'a key computed at run time',
      'const KEY = process.env.VITEST_KEY;\nexport default { test: { [KEY]: true } };\n',
      'test.projects',
      'KEY',
    ],
    [
      'a config merged into one from an installed package',
      "import { brokerDefaults } from '@trading/broker-kit';\nexport default mergeConfig(brokerDefaults, { test: { projects: [{ test: { name: 'unit' } }] } });\n",
      'test.projects',
      'brokerDefaults',
    ],
    [
      'a config from an installed package merged over one written here',
      "import { brokerDefaults } from '@trading/broker-kit';\nexport default mergeConfig({ test: { environment: 'node' } }, brokerDefaults);\n",
      'test.projects',
      'brokerDefaults',
    ],
  ])('warns about %s it cannot work out', async (_, content, key, source) => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.config.ts': content,
      'tests/a.test.ts': GLOBAL_TEST,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(
      inventory.diagnostics.map((diagnostic) => [
        diagnostic.code,
        diagnostic.message.split(' could')[0],
        diagnostic.source,
      ]),
    ).toEqual([['config-value-unknown', `The config's ${key}`, source]]);
  });

  it('reads globals from a config that a defineConfig declared in the file returns', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.config.ts':
        'function defineConfig(config) {\n  return config;\n}\nexport default defineConfig({ test: { globals: true } });\n',
      'tests/a.test.ts': GLOBAL_TEST,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.summary.testCount).toBe(1);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('reads no setting of the config when no file uses globals', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.config.ts': "export default { test: { globals: process.env.VITEST_GLOBALS === 'on' } };\n",
      'tests/a.test.ts': "import { test } from 'vitest';\ntest('charges the minimum', () => {});\n",
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.diagnostics).toEqual([]);
  });

  it('stops following a config whose constants or imports refer to each other', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.shared.ts': "import config from './vitest.config';\nexport default config;\n",
      'vitest.config.ts': [
        "import shared from './vitest.shared';",
        'const base = { ...local };',
        'const local = { ...base };',
        'export default mergeConfig(shared, local);',
        '',
      ].join('\n'),
      'tests/a.test.ts': GLOBAL_TEST,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.configs).toEqual([
      { relativeFilePath: 'vitest.config.ts', extends: ['vitest.shared.ts'], projects: null },
    ]);
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['config-value-unknown']);
  });
});

describe('scan options', () => {
  it.each([
    [null, 'options must be an object.'],
    [[], 'options must be an object.'],
    [{ patterns: [], framework: 'playwright' }, 'options.patterns must be a non-empty array of glob patterns.'],
    [{ patterns: [''], framework: 'playwright' }, 'options.patterns must be a non-empty array of glob patterns.'],
    [
      { patterns: ['tests'], framework: 'ava' },
      'options.framework must be "playwright", "vitest", "jest", "mocha", "jasmine", "cypress", "webdriverio", "node" or "bun".',
    ],
    [
      { patterns: ['tests'], framework: 'vitest', ignore: 'node_modules' },
      'options.ignore must be an array of glob patterns.',
    ],
    [
      { patterns: ['tests'], framework: 'vitest', comments: 'some' },
      'options.comments must be "all", "non-active" or "none".',
    ],
    [
      { patterns: ['tests'], framework: 'vitest', frameworkVersion: 'latest' },
      'options.frameworkVersion must be a version such as "1.63.0".',
    ],
    [
      { patterns: ['tests'], framework: 'vitest', frameworkVersion: 5 },
      'options.frameworkVersion must be a version such as "1.63.0".',
    ],
    [{ patterns: ['tests'], framework: 'vitest', root: '' }, 'options.root must be a non-empty string.'],
  ])('rejects %j', async (options, message) => {
    await expect(scan(options as unknown as ScanOptions)).rejects.toThrow(new TypeError(message));
  });

  it('stops with the reason of an aborted signal, before it starts or between files', async () => {
    const root = project({
      'package.json': '{}',
      'tests/orders.test.ts': "import { test } from 'vitest';\ntest('places a market order', () => {});\n",
    });
    const options = { root, patterns: ['tests/*.test.ts'], framework: 'vitest' as const };
    await expect(scan({ ...options, signal: 'stop' as unknown as AbortSignal })).rejects.toThrow(
      new TypeError('options.signal must be an AbortSignal.'),
    );
    await expect(scan({ ...options, signal: AbortSignal.abort(new Error('the session ended')) })).rejects.toThrow(
      'the session ended',
    );
    const live = new AbortController();
    expect((await scan({ ...options, signal: live.signal })).tests).toHaveLength(1);
    const later = new AbortController();
    const scanning = scan({ ...options, signal: later.signal });
    later.abort(new Error('the client cancelled'));
    await expect(scanning).rejects.toThrow('the client cancelled');
  });

  it('rejects a root that is not a directory', async () => {
    const root = project({ 'package.json': '{}' });
    await expect(scan({ root: path.join(root, 'package.json'), patterns: ['x'], framework: 'vitest' })).rejects.toThrow(
      TypeError,
    );
    await expect(scan({ root: path.join(root, 'missing'), patterns: ['x'], framework: 'vitest' })).rejects.toThrow(
      /^options\.root must be a directory, and .* is not one\.$/,
    );
  });
});

describe('scanSource options', () => {
  it.each([
    [{ code: 1, relativeFilePath: 'a.spec.ts', framework: 'playwright' }, 'options.code must be a string.'],
    [
      { code: '', relativeFilePath: '', framework: 'playwright' },
      'options.relativeFilePath must be a non-empty string.',
    ],
    [
      { code: '', relativeFilePath: 'a.spec.ts', framework: 'ava' },
      'options.framework must be "playwright", "vitest", "jest", "mocha", "jasmine", "cypress", "webdriverio", "node" or "bun".',
    ],
  ])('rejects %j', (options, message) => {
    expect(() => scanSource(options as never)).toThrow(new TypeError(message));
  });

  it('writes paths with / and without ./, and keeps the version given', () => {
    const inventory = scanSource({
      code: "import { test } from 'vitest';\ntest('fills', () => {});",
      relativeFilePath: '.\\tests\\orders\\fills.test.ts',
      framework: 'vitest',
      frameworkVersion: '4.1.0',
    });
    expect(inventory.tests[0]).toMatchObject({
      relativeFilePath: 'tests/orders/fills.test.ts',
      fileName: 'fills.test.ts',
    });
    expect(inventory.frameworkVersion).toBe('4.1.0');
  });

  it.each(['5.0.3', 'v1.63.0', '4.1', '5.0.0-beta.2', '1.64.0-alpha-2026-10-01.1+build.7'])(
    'accepts the version %s',
    (frameworkVersion) => {
      const inventory = scanSource({ code: '', relativeFilePath: 'a.test.ts', framework: 'vitest', frameworkVersion });
      expect(inventory.frameworkVersion).toBe(frameworkVersion.replace(/^v/, ''));
    },
  );

  it('rejects a long invalid version in time linear in its length', () => {
    const frameworkVersion = `1.2${'-a'.repeat(50_000)}!`;
    const started = performance.now();
    expect(() =>
      scanSource({ code: '', relativeFilePath: 'a.test.ts', framework: 'vitest', frameworkVersion }),
    ).toThrow(TypeError);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('scanFile', () => {
  it.each(['loadUnit', 'dependencies'] as const)(
    'keeps collected tests when dependency analysis fails in %s',
    (method) => {
      const graph = new DependencyGraph();
      vi.spyOn(graph, method).mockImplementationOnce(() => {
        throw new Error('unreadable project dependency');
      });
      const result = scanFile(
        "describe('orders', () => {\n it('fills market orders', () => {});\n it('cancels open orders', () => {});\n});",
        'orders.spec.ts',
        {
          framework: 'jasmine',
          version: null,
          readModule: null,
          comments: 'none',
          root: null,
          graph,
        },
      );
      expect(result.tests.map((test) => test.title)).toEqual(['fills market orders', 'cancels open orders']);
      expect(result.suites).toHaveLength(1);
      expect(result.tests[0]).toMatchObject({
        dependencies: ['orders.spec.ts'],
        hasUnfollowedDependencies: true,
      });
      expect(result.tests[0].dependencyHash).toMatch(/^[0-9a-f]{16}$/);
      expect(result.tests[0].unfollowedDependencies).toHaveLength(1);
      expect(result.tests[1].hasUnfollowedDependencies).toBe(method === 'loadUnit');
      expect(result.diagnostics.filter((item) => item.code === 'internal-error')).toHaveLength(1);
    },
  );

  it('turns an unexpected failure into an internal-error diagnostic for that file', () => {
    const result = scanFile("import { test } from '../fixtures';\ntest('fills', async () => {});", 'tests/a.spec.ts', {
      framework: 'playwright',
      version: null,
      comments: 'non-active',
      readModule: () => {
        throw new Error('disk on fire at /home/dana/trading-web/fixtures/index.ts');
      },
      root: '/home/dana/trading-web',
    });
    // The root is left out, so that the output has no absolute paths.
    expect(result.diagnostics).toEqual([
      {
        code: 'internal-error',
        level: 'error',
        message: 'Reading the file failed unexpectedly: disk on fire at ./fixtures/index.ts',
        relativeFilePath: 'tests/a.spec.ts',
        lineStart: null,
        columnStart: null,
        testId: null,
        source: null,
      },
    ]);
  });

  it('reports a thrown value that is not an Error', () => {
    const result = scanFile("import { test } from '../fixtures';\ntest('fills', async () => {});", 'tests/a.spec.ts', {
      framework: 'playwright',
      version: null,
      comments: 'non-active',
      readModule: () => {
        // A thrown value need not be an Error; the scan reports both kinds.
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw 'no permission';
      },
      root: null,
    });
    expect(result.diagnostics[0].message).toBe('Reading the file failed unexpectedly: no permission');
  });
});

describe('scan and links that point nowhere', () => {
  it('reports a test file that is a link to a missing file, and ignores other broken links', async () => {
    const root = project({ 'package.json': PLAYWRIGHT_PACKAGE, 'tests/orders.spec.ts': SPEC });
    symlinkSync(path.join(root, 'shared/moved.spec.ts'), path.join(root, 'tests/alerts.spec.ts'));
    symlinkSync(path.join(root, 'shared/notes.md'), path.join(root, 'tests/notes.md'));
    const inventory = await scanProject(root, { patterns: ['tests/*'] });
    expect(inventory.summary.testCount).toBe(1);
    expect(inventory.diagnostics.map((diagnostic) => [diagnostic.relativeFilePath, diagnostic.message])).toEqual([
      [
        'tests/alerts.spec.ts',
        'The file is a symbolic link to a file that could not be read: it does not exist (ENOENT).',
      ],
    ]);
  });
});

describe('scan reads the body of a test an imported helper declares', () => {
  it('points a warning about expect.assertions() at the call that registers the test', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'tests/support/orders.ts': `import { expect, test } from 'vitest';

export function rejectsZeroQuantity(symbol: string, checks: number) {
  test(\`rejects a zero quantity of \${symbol}\`, () => {
    expect.assertions(checks);
  });
}
`,
      'tests/orders.test.ts': `import { rejectsZeroQuantity } from './support/orders';
rejectsZeroQuantity('AAPL', count);
`,
    });
    const inventory = await scanProject(root, { patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.diagnostics).toMatchObject([
      { code: 'unresolved-option', relativeFilePath: 'tests/orders.test.ts', lineStart: 2, columnStart: 1 },
    ]);
  });
});
