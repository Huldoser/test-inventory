import { describe, expect, it } from 'vitest';
import { codes, onlyTest, PLAYWRIGHT_IMPORT, scanPlaywright, testNamed, titles } from './helpers.ts';

describe('Playwright imports', () => {
  it('recognizes test imported by name', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test('places a market order', async ({ page }) => {});`);
    expect(titles(inventory)).toEqual(['places a market order']);
  });

  it('recognizes test renamed on import', () => {
    const inventory = scanPlaywright(`
import { test as base } from '@playwright/test';
base('opens the order ticket', async ({ page }) => {});
`);
    expect(titles(inventory)).toEqual(['opens the order ticket']);
  });

  it('recognizes the default export, which is test', () => {
    const inventory = scanPlaywright(`
import pwTest from '@playwright/test';
pwTest.describe('watchlist', () => {
  pwTest('adds a symbol', async () => {});
});
`);
    expect(inventory.tests[0].fullName).toBe('watchlist > adds a symbol');
  });

  it('recognizes test on a namespace import', () => {
    const inventory = scanPlaywright(`
import * as pw from '@playwright/test';
pw.test.describe('portfolio', () => {
  pw.test('shows the total value', async () => {});
});
`);
    expect(inventory.tests[0].fullName).toBe('portfolio > shows the total value');
  });

  it('recognizes test from require, destructured, renamed or as the module', () => {
    const inventory = scanPlaywright(`
const { test, test: it } = require('@playwright/test');
import * as namespace from '@playwright/test';
const pw = require('@playwright/test');
const playwright = pw;
const alias = namespace;
test('logs in', async () => {});
it('logs out', async () => {});
pw.test('resets the password', async () => {});
pw('changes the password', async () => {});
playwright.test('unlocks the account', async () => {});
playwright('opens the account', async () => {});
alias.test('closes the account', async () => {});
require('@playwright/test').test('locks the account', async () => {});
`);
    expect(titles(inventory)).toEqual([
      'logs in',
      'logs out',
      'resets the password',
      'changes the password',
      'unlocks the account',
      'opens the account',
      'closes the account',
      'locks the account',
    ]);
  });

  it('ignores other properties of a required module and nested patterns', () => {
    const inventory = scanPlaywright(`
const { expect, test: { describe }, ...rest } = require('@playwright/test');
describe('orders', () => {});
`);
    expect(inventory.suites).toEqual([]);
  });

  it('recognizes playwright/test and component testing packages', () => {
    const inventory = scanPlaywright(`
import { test } from 'playwright/test';
import { test as ct } from '@playwright/experimental-ct-react';
test('renders the chart', async () => {});
ct('renders the order form', async ({ mount }) => {});
`);
    expect(titles(inventory)).toEqual(['renders the chart', 'renders the order form']);
  });

  it('recognizes the files playwright-bdd generates from Gherkin features', () => {
    const inventory = scanPlaywright(`// Generated from: features/limit-orders.feature
import { test } from 'playwright-bdd';

test.describe('Limit orders', () => {
  test('Rejects a limit price far from the last trade', { tag: ['@orders'] }, async ({ Given, When, Then }) => {
    await Given('I am on the order ticket for "AAPL"');
    await When('I place a buy limit order at 1 dollar');
    await Then('I see "Limit price is more than 50% away from the last trade."');
  });
});

// == technical section ==

test.use({
  $test: [({}, use) => use(test), { scope: 'test', box: true }],
  $uri: [({}, use) => use('features/limit-orders.feature'), { scope: 'test', box: true }],
});
`);
    expect(onlyTest(inventory)).toMatchObject({
      fullName: 'Limit orders > Rejects a limit price far from the last trade',
      tags: ['@orders'],
    });
    expect(inventory.diagnostics).toEqual([]);
  });

  it('ignores type-only imports and functions that only share the name', () => {
    const inventory = scanPlaywright(`
import type { test } from '@playwright/test';
import { mergeTests } from '@playwright/test';
const { helper } = require('./helpers');
function check(name, fn) {}
check('not a test', () => {});
mergeTests;
`);
    expect(inventory.tests).toEqual([]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('reports a file that imports Vitest or Jest', () => {
    const inventory = scanPlaywright(`
import { test } from 'vitest';
import { jest } from '@jest/globals';
test('computes fees', () => {});
`);
    expect(codes(inventory)).toEqual(['framework-mismatch', 'framework-mismatch']);
    expect(inventory.diagnostics[0]).toMatchObject({ level: 'error', lineStart: 2, columnStart: 1 });
    expect(inventory.tests).toEqual([]);
  });

  it('reports a test object from a local file, which scanSource cannot read', () => {
    const inventory = scanPlaywright(`
import { test, expect } from '../fixtures';
import { formatPrice } from '../helpers/format';
test('shows the buying power', async ({ portfolioPage }) => {
  await expect(portfolioPage.cashBalance).toHaveText(formatPrice(25_000));
});
test.describe('orders', () => {});
`);
    expect(inventory.diagnostics).toMatchObject([
      {
        code: 'unresolved-test-import',
        level: 'error',
        message: "'test' is imported from '../fixtures', which could not be read; tests that use it are missing.",
        lineStart: 2,
        columnStart: 10,
      },
    ]);
    expect(inventory.tests).toEqual([]);
  });
});

describe('Playwright test objects derived with extend and mergeTests', () => {
  it('follows extend, chained extends and mergeTests', () => {
    const inventory = scanPlaywright(`
import { test as base, mergeTests } from '@playwright/test';
import * as pw from '@playwright/test';
const withAccount = base.extend({ account: async ({}, use) => use({ id: 'acc-1' }) });
export const test = mergeTests(withAccount, withMarketData);
const withMarketData = base.extend({ quotes: [] }).extend({ candles: [] });
const viaNamespace = pw.mergeTests(test, pw.test.extend({ region: 'eu' }));
test('trades with an account', async ({ account }) => {});
withMarketData('reads quotes', async ({ quotes }) => {});
viaNamespace('combines fixtures', async () => {});
base.extend({ broker: 'paper' }).describe('paper trading', () => {
  base('fills instantly', async () => {});
});
`);
    expect(titles(inventory)).toEqual([
      'trades with an account',
      'reads quotes',
      'combines fixtures',
      'fills instantly',
    ]);
    expect(inventory.suites.map((suite) => suite.title)).toEqual(['paper trading']);
  });

  it('treats calls that derive or configure test objects as neither tests nor errors', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test.extend({ market: 'NASDAQ' });
test.use({ locale: 'en-GB', timezoneId: 'Europe/London' });
test.slow();
test.setTimeout(120_000);
test('waits for the close', async () => {
  test.slow();
  await test.step('opens the session', async () => {});
  test.expect(1).toBe(1);
  test.expect.soft(2).toBe(2);
  test.info().attach('screenshot', { body: Buffer.from('') });
});
`);
    expect(titles(inventory)).toEqual(['waits for the close']);
    expect(inventory.diagnostics).toEqual([]);
  });
});

describe('Playwright declarations', () => {
  it('reads a test with details between the title and the body', () => {
    const test = onlyTest(
      scanPlaywright(`${PLAYWRIGHT_IMPORT}
test('rejects an order above buying power', {
  tag: ['@risk', '@orders'],
  annotation: [
    { type: 'issue', description: 'TRD-104' },
    { type: 'flaky' },
  ],
}, async ({ orderTicket }) => {});
`),
    );
    expect(test.tags).toEqual(['@risk', '@orders']);
    expect(test.annotations).toEqual([
      { type: 'issue', description: 'TRD-104', lineStart: 5 },
      { type: 'flaky', description: null, lineStart: 6 },
    ]);
  });

  it.each([
    ['test.only', { state: 'active', isOnly: true }],
    ['test.skip', { state: 'skip', isSkipped: true, stateSource: 'test', stateLine: 2 }],
    ['test.fixme', { state: 'fixme', isFixme: true, stateSource: 'test' }],
    ['test.fail', { state: 'expectedToFail', isExpectedToFail: true, stateSource: 'test' }],
    ['test.fail.only', { state: 'expectedToFail', isOnly: true }],
  ])('reads %s as a declaration', (callee, expected) => {
    const test = onlyTest(
      scanPlaywright(`${PLAYWRIGHT_IMPORT}
${callee}('shows the P&L', async ({ page }) => {});`),
    );
    expect(test).toMatchObject({ ...expected, isConditional: false, condition: null });
  });

  it('reports test.fail.only before Playwright 1.49', () => {
    const inventory = scanPlaywright(
      `${PLAYWRIGHT_IMPORT}
test.fail.only('exports trades', async () => {});`,
      {
        frameworkVersion: '1.48.2',
      },
    );
    expect(onlyTest(inventory)).toMatchObject({ title: 'exports trades', state: 'notLoaded', isOnly: false });
    expect(inventory.diagnostics).toMatchObject([
      { code: 'invalid-chain', message: 'test.fail.only needs Playwright 1.49 or newer.', source: 'test.fail.only' },
    ]);
  });

  it.each([
    ["test.fail('rejects an order above buying power', async () => {})", 'expectedToFail', 'test.fail(title, body)'],
    [
      "test.skip('rejects an order above buying power', { tag: '@risk' }, async () => {})",
      'skip',
      'test.skip(title, details, body)',
    ],
    [
      "test.fixme('rejects an order above buying power', { tag: '@risk' }, async () => {})",
      'fixme',
      'test.fixme(title, details, body)',
    ],
    [
      "test.fail('rejects an order above buying power', { tag: '@risk' }, async () => {})",
      'expectedToFail',
      'test.fail(title, details, body)',
    ],
  ])('before Playwright 1.42, reads %s as a condition on every test in its scope', (call, state, form) => {
    const inventory = scanPlaywright(
      `${PLAYWRIGHT_IMPORT}
test.describe('order ticket', () => {
  test('submits a market order', async () => {});
  ${call};
  test('submits a limit order', async () => {});
});
test('shows the blotter', async () => {});`,
      { frameworkVersion: '1.41.2' },
    );
    expect(inventory.tests.map((test) => [test.title, test.state])).toEqual([
      ['submits a market order', state],
      ['submits a limit order', state],
      ['shows the blotter', 'active'],
    ]);
    const callee = form.slice(0, form.indexOf('('));
    expect(inventory.diagnostics).toMatchObject([
      {
        code: 'skip-without-body',
        level: 'warning',
        message: `${form} needs Playwright 1.42 or newer; before it, Playwright reads the title as a condition and applies ${callee}() to every test in the scope.`,
        lineStart: 4,
      },
    ]);
  });

  it('before Playwright 1.42, keeps the title tags of a test and leaves out its details', () => {
    const inventory = scanPlaywright(
      `${PLAYWRIGHT_IMPORT}
test('cancels an open order @orders', { tag: '@risk', annotation: { type: 'issue', description: 'TRD-412' } }, async () => {});`,
      { frameworkVersion: '1.41.2' },
    );
    expect(onlyTest(inventory)).toMatchObject({ state: 'active', tags: ['@orders'], annotations: [] });
    expect(inventory.diagnostics).toMatchObject([
      {
        code: 'invalid-chain',
        level: 'warning',
        message:
          'test(title, details, body) needs Playwright 1.42 or newer; before it, Playwright takes the details for the body, so the test fails when it runs, without their tags and annotations.',
        source: 'test',
      },
    ]);
  });

  it('before Playwright 1.42, reports a describe with details, which makes Playwright fail to load the file', () => {
    const inventory = scanPlaywright(
      `${PLAYWRIGHT_IMPORT}
test('shows the blotter', async () => {});
test.describe.serial('limit orders', { tag: '@orders' }, () => {
  test('places a limit order', async () => {});
});`,
      { frameworkVersion: '1.41.2' },
    );
    expect(inventory.tests.map((test) => [test.title, test.state])).toEqual([
      ['shows the blotter', 'notLoaded'],
      ['places a limit order', 'notLoaded'],
    ]);
    expect(inventory.diagnostics).toMatchObject([
      {
        code: 'invalid-chain',
        level: 'error',
        message:
          'test.describe.serial(title, details, body) needs Playwright 1.42 or newer; the call throws, so Playwright fails to load the file and runs no tests at all.',
        source: 'test.describe.serial',
      },
    ]);
  });

  it('before Playwright 1.42, lists a test without a body, which fails when it runs', () => {
    const inventory = scanPlaywright(
      `${PLAYWRIGHT_IMPORT}
test('shows the order history');
test('shows the blotter', async () => {});`,
      { frameworkVersion: '1.41.2' },
    );
    expect(inventory.tests.map((test) => [test.title, test.state])).toEqual([
      ['shows the order history', 'active'],
      ['shows the blotter', 'active'],
    ]);
    expect(inventory.diagnostics).toMatchObject([
      {
        code: 'test-without-body',
        level: 'warning',
        message: 'test() has no test body, so the test fails when it runs.',
        lineStart: 2,
      },
    ]);
  });

  it("before Playwright 1.42, gives a test only the tags of its own title, as Playwright's report does", () => {
    const inventory = scanPlaywright(
      `${PLAYWRIGHT_IMPORT}
test.describe('market orders @smoke', () => {
  test('buys at the ask @orders', async () => {});
});`,
      { frameworkVersion: '1.41.2' },
    );
    expect(onlyTest(inventory).tags).toEqual(['@orders']);
    expect(inventory.suites[0].tags).toEqual([]);
  });

  it('reports a test without a body, which fails the whole file in Playwright', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test('shows the order history');
test.only();
`);
    expect(inventory.tests).toEqual([]);
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      'test() has no test body, so Playwright fails to load the file and runs no tests at all.',
      'test.only() has no test body, so Playwright fails to load the file and runs no tests at all.',
    ]);
  });

  it('reads test.skip and fixme with a body passed by name as tests, whatever their title', () => {
    const inventory = scanPlaywright(
      `${PLAYWRIGHT_IMPORT}
test.describe('short sells', () => {
  test.skip(\`applies the short-sale rule on \${process.env.TRADING_VENUE}\`, checkShortSale);
  test.fixme('locates shares to borrow on ' + process.env.TRADING_VENUE, checkShortSale);
  test('books the commission', async () => {});
});
async function checkShortSale({ page }) {}
`,
    );
    expect(inventory.tests.map((test) => [test.title, test.state, test.isConditional])).toEqual([
      ['`applies the short-sale rule on ${process.env.TRADING_VENUE}`', 'skip', false],
      ["'locates shares to borrow on ' + process.env.TRADING_VENUE", 'fixme', false],
      ['books the commission', 'active', false],
    ]);
  });

  it('reads test.fixme with a title and an imported body as a test, and with two strings as a condition', () => {
    const inventory = scanPlaywright(
      `${PLAYWRIGHT_IMPORT}
import { checkShortSale } from './checks';
test.describe('short sells', () => {
  test.fixme('locates shares to borrow', checkShortSale);
});
test.describe('margin', () => {
  test.fixme('margin calls', 'the margin engine is being rewritten');
  test('raises a margin call', async () => {});
});
`,
    );
    expect(inventory.tests.map((test) => [test.fullName, test.state, test.reason])).toEqual([
      ['short sells > locates shares to borrow', 'fixme', null],
      ['margin > raises a margin call', 'fixme', 'the margin engine is being rewritten'],
    ]);
  });

  it('reads test.skip with only a title as a condition that skips the whole scope before Playwright 1.65', () => {
    const inventory = scanPlaywright(
      `${PLAYWRIGHT_IMPORT}
test.describe('margin', () => {
  test.skip('margin calls are not built yet');
  test('shows the margin requirement', async () => {});
});
`,
      { frameworkVersion: '1.64.1' },
    );
    expect(onlyTest(inventory)).toMatchObject({
      state: 'skip',
      stateSource: 'suite',
      isConditional: false,
      reason: null,
    });
    expect(inventory.diagnostics).toMatchObject([{ code: 'skip-without-body', level: 'warning', lineStart: 3 }]);
  });

  it('reads a lone string in test.skip, fixme and fail as the reason from Playwright 1.65 (TI-95)', () => {
    const inventory = scanPlaywright(
      `${PLAYWRIGHT_IMPORT}
const NOT_BUILT = 'margin calls are not built yet';
test.describe('margin', () => {
  test.fixme(NOT_BUILT);
  test('shows the margin requirement', async () => {});
});
test('exports the blotter as CSV', async () => {
  test.skip('CSV export is not implemented yet');
});
test('rounds the commission', async () => {
  test.fail(\`rounding is off by one cent\`);
});
test('settles a trade', async ({ browserName }) => {
  test.skip(\`no settlement feed on \${browserName}\`);
});
test('books the fee', async () => {
  test.skip('');
});
`,
      { frameworkVersion: '1.65.0' },
    );
    expect(
      inventory.tests.map((test) => [test.title, test.state, test.isConditional, test.reason, test.hasDynamicReason]),
    ).toEqual([
      ['shows the margin requirement', 'fixme', false, 'margin calls are not built yet', false],
      ['exports the blotter as CSV', 'skip', false, 'CSV export is not implemented yet', false],
      ['rounds the commission', 'expectedToFail', false, 'rounding is off by one cent', false],
      ['settles a trade', 'skip', false, '`no settlement feed on ${browserName}`', true],
      ['books the fee', 'active', false, null, false],
    ]);
    expect(codes(inventory)).toEqual(['dynamic-reason']);
  });

  it('reports chains that are not part of the API, and lists the tests they declare as not loaded', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test.only.skip('places a stop order', async () => {});
test.describe.skip.only('alerts', () => {
  test('fires on a price cross', async () => {});
});
test.skip(true).only('closes a position', async () => {});
test.retry('retries a fill', async () => {});
test.beforeEach.only('signs in', async () => {});
test.step.skip('opens the ticket', async () => {});
test.abort('market closed');
test.skip.describe('margin calls', () => {
  test('sends a margin call', async () => {});
});
`);
    expect(inventory.tests.map((test) => [test.fullName, test.state])).toEqual([
      ['places a stop order', 'notLoaded'],
      ['alerts > fires on a price cross', 'notLoaded'],
      ['closes a position', 'notLoaded'],
      ['retries a fill', 'notLoaded'],
      ['margin calls > sends a margin call', 'notLoaded'],
    ]);
    expect(codes(inventory)).toEqual(Array(6).fill('invalid-chain'));
  });

  it('reports a rest property in fixture arguments, which Playwright refuses, and lists the tests as not loaded (TI-36)', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
const accountTest = test.extend({ account: async ({ page, ...fixtures }, use) => use(page) });
test.beforeEach(async ({ page, ...fixtures }) => {});
test.skip(({ browserName, ...rest }) => browserName === 'webkit', 'no WebKit');
test('fills an order', async ({ page, ...fixtures }) => {});
test('cancels an order', async ({ page: { mouse, ...pointer } }) => {
  await test.step('opens the blotter', async ({ ...step }) => {});
});
test('amends an order', async (fixtures) => {});
`);
    expect(inventory.tests.map((test) => [test.fullName, test.state])).toEqual([
      ['fills an order', 'notLoaded'],
      ['cancels an order', 'notLoaded'],
      ['amends an order', 'notLoaded'],
    ]);
    expect(inventory.diagnostics.map((item) => [item.code, item.lineStart, item.source])).toEqual([
      ['invalid-fixture-argument', 2, '...fixtures'],
      ['invalid-fixture-argument', 3, '...fixtures'],
      ['invalid-fixture-argument', 4, '...rest'],
      ['invalid-fixture-argument', 5, '...fixtures'],
    ]);
  });

  it('takes a class passed as a test body as no function, and a fixture object that spreads itself as none', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
class Checkout { constructor({ page, ...rest }) {} }
test('pays for an order', Checkout);
const fixtures = { ...fixtures };
const deskTest = test.extend(fixtures);
`);
    expect(inventory.tests.map((item) => [item.title, item.state])).toEqual([['pays for an order', 'active']]);
    expect(codes(inventory)).toEqual([]);
  });

  it('reads every form of test.extend() fixtures for a rest property (TI-36)', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
async function marketData({ page, ...fixtures }, use) { await use(page); }
const BASE_FIXTURES = { venue: async ({ ...fixtures }, use) => use('XNAS') };
const deskTest = test.extend({
  ...BASE_FIXTURES,
  account: [async ({ page, ...fixtures }, use) => use(page), { scope: 'worker' }],
  marketData,
  ['broker']: async ({ page }, use) => use(page),
  currency: 'USD',
});
const plainTest = test.extend();
const sharedTest = test.extend(BASE_FIXTURES);
let mutableFixtures = { venue: async ({ page }, use) => use('XLON') };
const variableTest = test.extend(mutableFixtures);
const builtTest = test.extend(fixturesFor('equities'));
deskTest('fills an order', async ({ account }) => {});
`);
    expect(inventory.diagnostics.map((item) => [item.code, item.lineStart])).toEqual([
      ['invalid-fixture-argument', 2],
      ['invalid-fixture-argument', 3],
      ['invalid-fixture-argument', 6],
    ]);
  });

  it('reports step.skip before 1.50 and abort before 1.60', () => {
    const inventory = scanPlaywright(
      `${PLAYWRIGHT_IMPORT}
test('fills an order', async () => {
  await test.step.skip('confirms the order', async () => {});
  test.abort('broker is down');
});
`,
      { frameworkVersion: '1.49.0' },
    );
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      'test.step.skip needs Playwright 1.50 or newer.',
      'test.abort needs Playwright 1.60 or newer.',
    ]);
  });

  it('keeps tags in the title, removes them for titleWithoutTags and lists them first', () => {
    const test = onlyTest(
      scanPlaywright(`${PLAYWRIGHT_IMPORT}
test.describe('orders @orders', { tag: '@regression' }, () => {
  test('fills a market order @smoke  @fast', { tag: '@risk' }, async () => {});
});
`),
    );
    expect(test).toMatchObject({
      title: 'fills a market order @smoke  @fast',
      titleWithoutTags: 'fills a market order',
      suitePath: ['orders @orders'],
      tags: ['@orders', '@regression', '@smoke', '@fast', '@risk'],
    });
  });

  it('reports a tag without @, which Playwright rejects, and keeps the valid ones', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test('cancels an order', { tag: ['@orders', 'smoke'] }, async () => {});
`);
    expect(onlyTest(inventory).tags).toEqual(['@orders']);
    expect(inventory.diagnostics).toMatchObject([{ code: 'tag-without-at', level: 'error', source: 'smoke' }]);
  });

  it('resolves tags and annotations from constants in the same file', () => {
    const test = onlyTest(
      scanPlaywright(`${PLAYWRIGHT_IMPORT}
const TAGS = { smoke: '@smoke', risk: '@risk' } as const;
const ISSUE = { type: 'issue', description: 'TRD-' + 512 };
const DETAILS = { tag: [TAGS.smoke, \`\${TAGS.risk}\`], annotation: ISSUE };
test('blocks a trade over the daily loss limit', DETAILS, async () => {});
`),
    );
    expect(test.tags).toEqual(['@smoke', '@risk']);
    expect(test.annotations).toEqual([{ type: 'issue', description: 'TRD-512', lineStart: 5 }]);
  });

  it('warns about tags and annotations that cannot be worked out, and keeps the rest', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
import { TAGS, ISSUES } from './tags';
test('sends a fill notification', {
  tag: ['@orders', TAGS.notifications, process.env.EXTRA_TAG, ...TAGS.all],
  annotation: [ISSUES.notifications, { type: 7 }, ...ISSUES.all, null],
}, async () => {});
test('marks the order as filled', { tag: TAGS.orders, annotation: ISSUES.fills }, async () => {});
`);
    expect(testNamed(inventory, 'sends a fill notification').tags).toEqual(['@orders']);
    expect(inventory.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.source, diagnostic.message])).toEqual(
      [
        [
          'unresolved-tag',
          'TAGS.notifications',
          "Tag value TAGS.notifications comes from './tags' and could not be worked out; the tag is missing.",
        ],
        [
          'unresolved-tag',
          'process.env.EXTRA_TAG',
          'Tag value process.env.EXTRA_TAG could not be worked out; the tag is missing.',
        ],
        [
          'unresolved-tag',
          'TAGS.all',
          "Tag value TAGS.all comes from './tags' and could not be worked out; the tag is missing.",
        ],
        [
          'unresolved-annotation',
          'ISSUES.notifications',
          "Annotation ISSUES.notifications comes from './tags' and could not be worked out; it is missing.",
        ],
        ['unresolved-annotation', '{ type: 7 }', 'Annotation { type: 7 } could not be worked out; it is missing.'],
        ['unresolved-annotation', 'null', 'Annotation null could not be worked out; it is missing.'],
        [
          'unresolved-tag',
          'TAGS.orders',
          "Tag value TAGS.orders comes from './tags' and could not be worked out; the tag is missing.",
        ],
        [
          'unresolved-annotation',
          'ISSUES.fills',
          "Annotation ISSUES.fills comes from './tags' and could not be worked out; it is missing.",
        ],
      ],
    );
  });

  it('reads details spread from other objects', () => {
    const test = onlyTest(
      scanPlaywright(`${PLAYWRIGHT_IMPORT}
import { SHARED } from './details';
const BASE = { tag: '@orders', annotation: { type: 'owner', description: 'trading' } };
test('fills a stop order', { ...BASE, ...SHARED, ['lock']: 'broker', 'tag': ['@orders', '@stops'] }, async () => {});
`),
    );
    expect(test).toMatchObject({ tags: ['@orders', '@stops'], annotations: [{ type: 'owner' }], locks: ['broker'] });
  });

  it('ignores calls on test with a computed or private member', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
const method = 'skip';
test[method]('fills', async () => {});
class Suite { #test = test; run() { this.#test.only('fills', async () => {}); } }
`);
    expect(inventory.tests).toEqual([]);
  });

  it('reports details that are not an object, or come from an import', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
import { DETAILS } from './details';
const LEVELS = [10, 20];
const ENABLED = true;
test('shows the order book', DETAILS, async () => {});
test('shows the depth', LEVELS, async () => {});
test('shows the spread', { [ENABLED]: '@quotes', tag: '@smoke' }, async () => {});
`);
    expect(inventory.tests.map((test) => test.tags)).toEqual([[], [], ['@smoke']]);
    expect(inventory.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.source])).toEqual([
      ['unresolved-option', 'DETAILS'],
      ['unresolved-option', 'LEVELS'],
      ['unresolved-option', "[ENABLED]: '@quotes'"],
    ]);
  });

  it('reads locks from Playwright 1.63, inherited from describes', () => {
    const code = `${PLAYWRIGHT_IMPORT}
test.describe('account settings', { lock: 'user-settings' }, () => {
  test('changes the base currency', { lock: ['user-settings', 'fx-rates'] }, async () => {});
});
`;
    expect(onlyTest(scanPlaywright(code)).locks).toEqual(['user-settings', 'fx-rates']);
    expect(scanPlaywright(code).suites[0].locks).toEqual(['user-settings']);
    expect(onlyTest(scanPlaywright(code, { frameworkVersion: '1.62.0' })).locks).toEqual([]);
  });

  it('reads locks from describe.configure from Playwright 1.64, for the file or the describe it is called in', () => {
    const code = `${PLAYWRIGHT_IMPORT}
import { ALERTS_LOCK } from './locks';
test.describe.configure({ lock: 'user-settings' });
test.describe('risk profile', () => {
  test.describe.configure({ lock: ['risk-profile'], mode: 'serial' });
  test('raises the daily loss limit', { lock: 'watchlist' }, async () => {});
  test.describe('alerts', () => {
    test.describe.configure({ lock: ALERTS_LOCK });
    test('mutes alerts for an hour', async () => {});
  });
});
test('logs out', async () => {});
`;
    const inventory = scanPlaywright(code, { frameworkVersion: '1.64.0' });
    expect(inventory.tests.map((test) => [test.title, test.locks, test.isSerial])).toEqual([
      ['raises the daily loss limit', ['user-settings', 'risk-profile', 'watchlist'], true],
      ['mutes alerts for an hour', ['user-settings', 'risk-profile'], true],
      ['logs out', ['user-settings'], false],
    ]);
    expect(inventory.suites.map((suite) => [suite.title, suite.locks])).toEqual([
      ['risk profile', ['risk-profile']],
      ['alerts', []],
    ]);
    expect(inventory.diagnostics).toMatchObject([{ code: 'unresolved-option', lineStart: 8, source: 'ALERTS_LOCK' }]);
    const before = scanPlaywright(code, { frameworkVersion: '1.63.0' });
    expect(before.tests.map((test) => test.locks)).toEqual([['watchlist'], [], []]);
    expect(codes(before)).toEqual([]);
  });

  it('keeps the mode of describe.configure when its lock cannot be worked out', () => {
    const inventory = scanPlaywright(
      `${PLAYWRIGHT_IMPORT}
import { BROKER_LOCK } from './locks';
test.describe('withdrawals', () => {
  test.describe.configure({ mode: 'serial', lock: BROKER_LOCK });
  test('withdraws to the linked bank account', async () => {});
});
`,
      { frameworkVersion: '1.64.0' },
    );
    expect(onlyTest(inventory)).toMatchObject({ isSerial: true, locks: [] });
    expect(inventory.diagnostics).toMatchObject([{ code: 'unresolved-option', lineStart: 4, source: 'BROKER_LOCK' }]);
  });

  it('applies locks set by describe.configure in a helper where the helper is called', () => {
    const inventory = scanPlaywright(
      `${PLAYWRIGHT_IMPORT}
function lockBrokerAccount() {
  test.describe.configure({ lock: 'broker-account' });
}
test.describe('withdrawals', () => {
  lockBrokerAccount();
  test('withdraws to the linked bank account', async () => {});
});
`,
      { frameworkVersion: '1.64.0' },
    );
    expect(onlyTest(inventory).locks).toEqual(['broker-account']);
    expect(codes(inventory)).toEqual([]);
  });

  it('reads annotations pushed with test.info() in the test body', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test.describe('statements', { annotation: { type: 'owner', description: 'reporting team' } }, () => {
  test('downloads the monthly statement', async () => {
    test.info().annotations.push({ type: 'issue', description: 'TRD-618' }, ...extra);
    test.info().annotations.push(ISSUE_FROM_ENV);
  });
});
test.info().annotations.push({ type: 'outside', description: 'not in a test' });
`);
    expect(onlyTest(inventory).annotations).toEqual([
      { type: 'owner', description: 'reporting team', lineStart: 2 },
      { type: 'issue', description: 'TRD-618', lineStart: 4 },
    ]);
    expect(codes(inventory)).toEqual(['unresolved-annotation']);
  });

  it('reads a dynamic title as its source text with a warning', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
import { SYMBOL } from './symbols';
const venue = 'NASDAQ';
test(\`quotes \${SYMBOL} on \${venue}\`, async () => {});
test(\`lists \${venue}\` + ' symbols', async () => {});
test(...titleAndBody);
`);
    expect(inventory.tests.map((test) => [test.title, test.hasDynamicTitle, test.bodyHash])).toEqual([
      ['`quotes ${SYMBOL} on ${venue}`', true, expect.any(String)],
      ['lists NASDAQ symbols', false, expect.any(String)],
      ['...titleAndBody', true, null],
    ]);
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      "Title `quotes ${SYMBOL} on ${venue}` comes from './symbols' and could not be worked out; the record uses its source text.",
      'Title ...titleAndBody could not be worked out; the record uses its source text.',
    ]);
  });
});

describe('Playwright describes', () => {
  it.each([
    ['test.describe', {}],
    ['test.describe.only', { isOnly: true }],
    ['test.describe.skip', { isSkipped: true }],
    ['test.describe.fixme', { isFixme: true }],
    ['test.describe.serial', { isSerial: true }],
    ['test.describe.serial.only', { isSerial: true, isOnly: true }],
    ['test.describe.parallel', { isParallel: true }],
    ['test.describe.parallel.only', { isParallel: true, isOnly: true }],
  ])('reads %s', (callee, expected) => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
${callee}('alerts', () => {
  test('creates an alert', async () => {});
});`);
    expect(inventory.suites[0]).toMatchObject({
      isOnly: false,
      isSkipped: false,
      isFixme: false,
      isSerial: false,
      isParallel: false,
      ...expected,
    });
  });

  it('leaves an anonymous describe out of paths and titles', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test.describe('backtests', () => {
  test.describe(() => {
    test.describe.configure({ mode: 'serial' });
    test('runs the backtest', async () => {});
  });
});
`);
    expect(inventory.suites.map((suite) => [suite.title, suite.path])).toEqual([
      ['backtests', ['backtests']],
      ['', ['backtests']],
    ]);
    expect(onlyTest(inventory)).toMatchObject({
      suitePath: ['backtests'],
      fullName: 'backtests > runs the backtest',
      isSerial: true,
    });
  });

  it('records a describe without a callback and ignores one without arguments', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test.describe('short selling');
test.describe();
`);
    expect(inventory.suites).toMatchObject([{ title: 'short selling', bodyHash: null }]);
  });

  it('reports an async describe callback that awaits', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test.describe('market data', async () => {
  const symbols = await loadSymbols();
  test('loads quotes', async () => {});
});
test.describe('order book', async () => {
  for await (const level of levels()) {}
});
test.describe('fills', async () => {
  test('streams fills', async () => {
    await waitForFill();
  });
});
`);
    expect(codes(inventory)).toEqual(['async-describe', 'async-describe']);
    expect(inventory.diagnostics[0]).toMatchObject({ lineStart: 2, columnStart: 30 });
  });

  it('applies describe.configure to the describe or the file, the last call winning', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
import { MODE } from './config';
test.describe.configure({ mode: 'parallel' });
test.describe('order lifecycle', () => {
  test.describe.configure({ mode: 'serial', retries: 1 });
  test('places the order', async () => {});
});
test.describe('reports', () => {
  test.describe.configure({ mode: 'parallel' });
  test.describe.configure({ mode: 'default' });
  test('builds the daily report', async () => {});
});
test.describe('alerts', () => {
  test.describe.configure(MODE);
  test.describe.configure();
  test('creates an alert', async () => {
    test.describe.configure({ mode: 'serial' });
  });
});
`);
    expect(inventory.tests.map((test) => [test.title, test.isParallel, test.isSerial])).toEqual([
      ['places the order', false, true],
      ['builds the daily report', false, false],
      ['creates an alert', true, false],
    ]);
  });
});

describe('Playwright skip, fixme and fail calls', () => {
  it('applies a file-level test.skip() to every test in the file', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test.skip();
test('opens the chart', async () => {});
`);
    expect(onlyTest(inventory)).toMatchObject({
      state: 'skip',
      stateSource: 'file',
      stateLine: 2,
      isConditional: false,
    });
  });

  it('applies a describe-level condition and reason to the tests in the describe', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test.describe('price stream', () => {
  test.fixme(({ browserName }) => browserName === 'webkit', 'WebSocket reconnects in a loop');
  test('streams quotes', async () => {});
});
`);
    expect(inventory.suites[0]).toMatchObject({
      isFixme: true,
      isConditional: true,
      condition: "browserName === 'webkit'",
      reason: 'WebSocket reconnects in a loop',
    });
    expect(onlyTest(inventory)).toMatchObject({
      state: 'fixme',
      stateSource: 'suite',
      condition: "browserName === 'webkit'",
    });
  });

  it('uses the whole callback as the condition when it has a block body', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test.skip(({ isMobile }) => { return isMobile; }, 'The order book needs a wide screen');
test('shows ten price levels', async () => {});
`);
    expect(onlyTest(inventory).condition).toBe('({ isMobile }) => { return isMobile; }');
  });

  it('works out conditions written as constants', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
const PAPER_TRADING = true;
const LIVE = !PAPER_TRADING;
test.describe('live orders', () => {
  test.skip(LIVE, 'Only runs against the live broker');
  test('sends a live order', async () => {});
});
test.describe('paper orders', () => {
  test.fixme(PAPER_TRADING, \`Paper broker is down\`);
  test('fills a paper order', async () => {});
});
`);
    expect(inventory.tests.map((test) => [test.title, test.state, test.isConditional, test.reason])).toEqual([
      ['sends a live order', 'active', false, null],
      ['fills a paper order', 'fixme', false, 'Paper broker is down'],
    ]);
  });

  it('applies calls in the test body to that test, with the conditions around them', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test('trades on the weekend', async ({ browserName, page }) => {
  if (process.env.MARKET_DATA === 'delayed') {
    test.skip(browserName === 'firefox', 'Delayed data never updates on Firefox');
  } else {
    test.fail();
  }
});
`);
    expect(onlyTest(inventory)).toMatchObject({
      state: 'skip',
      isConditional: true,
      condition: "process.env.MARKET_DATA === 'delayed' && browserName === 'firefox'",
      reason: 'Delayed data never updates on Firefox',
      stateSource: 'test',
      stateLine: 4,
    });
  });

  it('records the reason as source text when it cannot be worked out', () => {
    const test = onlyTest(
      scanPlaywright(`${PLAYWRIGHT_IMPORT}
import { REASONS } from './reasons';
test('settles a trade', async () => {
  test.fixme(true, REASONS.settlement);
});
`),
    );
    expect(test).toMatchObject({ state: 'fixme', reason: 'REASONS.settlement', isConditional: false });
  });

  it('applies calls in beforeEach and beforeAll hooks to every test in the scope', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
import { isMarketClosed } from './market-hours';
test.describe('price alerts', () => {
  test.beforeEach(async ({ page }) => {
    test.skip(isMarketClosed(), 'Alerts only trigger while the market is open');
    await page.goto('/alerts');
  });
  test.afterAll(async () => {});
  test('triggers an alert', async () => {});
});
test.beforeAll('opens the session', async () => {
  test.fail(process.env.BROKER === 'paper');
});
`);
    expect(onlyTest(inventory)).toMatchObject({
      state: 'skip',
      condition: 'isMarketClosed()',
      stateSource: 'suite',
    });
  });

  it('applies calls in a function passed by name to a hook or a test, like ones written in place', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
function skipWhenClosed() {
  test.skip(process.env.MARKET === 'closed', 'Alerts only trigger while the market is open');
}
const failsOnPaper = async () => {
  test.fail(process.env.BROKER === 'paper');
};
test.describe('price alerts', () => {
  test.beforeEach(skipWhenClosed);
  test('triggers an alert', async () => {});
});
test('rejects a short sale', failsOnPaper);
`);
    expect(inventory.tests.map((test) => [test.title, test.state, test.condition, test.stateSource])).toEqual([
      ['triggers an alert', 'skip', "process.env.MARKET === 'closed'", 'suite'],
      ['rejects a short sale', 'expectedToFail', "process.env.BROKER === 'paper'", 'test'],
    ]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('lets a call in a test or hook body lose to a fixme describe, which keeps the test from running', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test.describe.fixme('short selling', () => {
  test('borrows shares', async () => {
    test.skip();
  });
});
test.describe('locates', () => {
  test.fixme();
  test.beforeEach(async () => {
    test.skip();
  });
  test('finds a lender', async () => {});
});
test.fail('rejects a naked short', async () => {
  test.skip();
});
test.describe('margin', () => {
  test.fail();
  test('rejects an oversized order', async () => {
    test.fail(true, 'the broker caps the order size');
  });
});
`);
    expect(inventory.tests.map((test) => [test.title, test.state, test.stateSource, test.stateLine])).toEqual([
      ['borrows shares', 'fixme', 'suite', 2],
      ['finds a lender', 'fixme', 'suite', 8],
      ['rejects a naked short', 'skip', 'test', 15],
      // Both run the test, so the expected failure nearest the test is the one that applies.
      ['rejects an oversized order', 'expectedToFail', 'test', 20],
    ]);
    expect(inventory.tests.at(-1)?.reason).toBe('the broker caps the order size');
  });

  it('ignores a call whose condition is always false', () => {
    const test = onlyTest(
      scanPlaywright(`${PLAYWRIGHT_IMPORT}
test('fills a stop order', async () => {
  test.skip(false, 'never');
  test.fixme(0);
});
`),
    );
    expect(test.state).toBe('active');
  });

  it('joins nested conditions with && and keeps their grouping', () => {
    const test = onlyTest(
      scanPlaywright(`${PLAYWRIGHT_IMPORT}
test('shows margin', async ({ isMobile, browserName }) => {
  if (isMobile || browserName === 'webkit') {
    test.skip(process.env.CI ? true : isMobile, 'narrow layout');
  }
});
`),
    );
    expect(test.condition).toBe("(isMobile || browserName === 'webkit') && (process.env.CI ? true : isMobile)");
  });
});

describe('Playwright nesting', () => {
  it('ignores hooks declared inside a test and hooks without a function', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test.beforeEach();
test('places an order', async () => {
  test.beforeEach(async () => {
    test.skip();
  });
});
`);
    expect(onlyTest(inventory).state).toBe('skip');
  });

  it('reports tests and describes declared inside a test or hook and leaves them out', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test('places an order', async () => {
  test('confirms the order', async () => {});
});
test.beforeEach(async () => {
  test.describe('cleanup', () => {});
});
`);
    expect(titles(inventory)).toEqual(['places an order']);
    expect(inventory.suites).toEqual([]);
    expect(codes(inventory)).toEqual(['nested-test', 'nested-test']);
  });

  it('marks tests declared in loops, conditions and functions', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
const SYMBOLS = ['AAPL', 'MSFT'];
for (const symbol of SYMBOLS) {
  test(\`quotes \${symbol}\`, async () => {});
}
SYMBOLS.forEach((symbol) => test(\`charts \${symbol}\`, async () => {}));
SYMBOLS.forEach(defineQuoteTest, [1, , 2]);
SYMBOLS.map(function (symbol) {
  test('lists ' + symbol, async () => {});
});
let attempt = 0;
while (attempt++ < 2) test('retries the order', async () => {});
if (process.env.LIVE_BROKER) {
  test('sends a live order', async () => {});
}
process.env.CI && test('runs on CI only', async () => {});
function defineOrderTests(side) {
  test(\`places a \${side} order\`, async () => {});
}
defineOrderTests('buy');
`);
    expect(
      inventory.tests.map((test) => [test.title, test.isInLoop, test.isInCondition, test.isInFunction, test.caseCount]),
    ).toEqual([
      ['`quotes ${symbol}`', true, false, false, 2],
      ['`charts ${symbol}`', true, false, false, 2],
      ["'lists ' + symbol", true, false, false, 2],
      ['retries the order', true, false, false, null],
      ['sends a live order', false, true, false, null],
      ['runs on CI only', false, true, false, null],
      ['places a buy order', false, false, true, null],
    ]);
    // Only the loop the scan can't count needs a warning; caseCount says how many tests the others register.
    expect(codes(inventory).filter((code) => code === 'test-in-loop')).toHaveLength(1);
  });
});

describe('Playwright tests in loops', () => {
  it('counts the passes of loops over values the scan can work out, nested loops and describes included', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
const FEES = { retail: 25, professional: 10, marketMaker: 0 };
const VENUES = ['NASDAQ', 'NYSE'];
for (const tier in FEES) {
  test(\`charges the \${tier} fee\`, async () => {});
}
for (const venue of VENUES) {
  test.describe(\`\${venue} routing\`, () => {
    Object.entries(FEES).forEach(([tier, bps]) => {
      test(\`routes a \${tier} order at \${bps} bps\`, async () => {});
    });
  });
}
for (const index in null) test('never runs', async () => {});
for (const symbol of 'AAPL') test(\`quotes \${symbol}\`, async () => {});
for (const venue in loadVenues()) test(\`connects to \${venue}\`, async () => {});
loadVenues().map((venue) => test(\`lists \${venue}\`, async () => {}));
`);
    expect(inventory.tests.map((test) => [test.title, test.caseCount])).toEqual([
      ['`charges the ${tier} fee`', 3],
      ['`routes a ${tier} order at ${bps} bps`', 6],
      ['never runs', 0],
      ['`quotes ${symbol}`', null],
      ['`connects to ${venue}`', null],
      ['`lists ${venue}`', null],
    ]);
    expect(inventory.diagnostics.filter((item) => item.code === 'test-in-loop').map((item) => item.lineStart)).toEqual([
      15, 16, 17,
    ]);
  });
});

describe('Playwright loops whose passes the scan does not count', () => {
  it('leaves the count unknown when the body can leave a pass early, or registers the test under a condition', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
const SIDES = ['buy', 'sell', 'short'];
for (const side of SIDES) {
  if (side === 'short') continue;
  test(\`rejects a zero \${side} quantity\`, async () => {});
}
for (const side of SIDES) {
  test(\`fills a \${side} order\`, async () => {});
  break;
}
SIDES.forEach((side) => {
  if (side === 'short') return;
  test(\`cancels a \${side} order\`, async () => {});
});
for (const side of SIDES) {
  if (side !== 'short') test(\`borrows for a \${side} order\`, async () => {});
}
if (process.env.CI) {
  for (const side of SIDES) test(\`settles a \${side} order\`, async () => {});
}
for (const side of SIDES) {
  test(\`books a \${side} order\`, async () => {
    for (const leg of [1, 2]) if (leg > 1) break;
  });
}
`);
    expect(inventory.tests.map((test) => [test.title, test.caseCount])).toEqual([
      ['`rejects a zero ${side} quantity`', null],
      ['`fills a ${side} order`', null],
      ['`cancels a ${side} order`', null],
      ['`borrows for a ${side} order`', null],
      ['`settles a ${side} order`', 3],
      ['`books a ${side} order`', 3],
    ]);
  });

  it('counts the keys of a numeric enum both ways, as TypeScript emits it', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
enum Side { Buy, Sell }
enum Venue { Nasdaq = 'NASDAQ' }
for (const side in Side) test(\`places a \${side} order\`, async () => {});
test(\`sides \${Object.keys(Side).join(',')} on \${Object.keys(Venue).join()}\`, async () => {});
`);
    expect(inventory.tests.map((test) => [test.title, test.caseCount])).toEqual([
      ['`places a ${side} order`', 4],
      ['sides 0,1,Buy,Sell on Nasdaq', null],
    ]);
  });

  it('registers a fixed title once in a loop of one pass, so Playwright loads the file', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
for (const side of ['buy']) test('places an order', async () => {});
for (const side of []) test('places no order', async () => {});
`);
    expect(inventory.tests.map((test) => [test.state, test.caseCount])).toEqual([
      ['active', 1],
      ['active', 0],
    ]);
    expect(codes(inventory)).toEqual([]);
  });

  it('says the count is unknown in its warning', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
while (loadSymbols()) test('quotes a symbol', async () => {});
`);
    const warnings = inventory.diagnostics.filter((item) => item.code === 'test-in-loop');
    expect(warnings.map((item) => item.message)).toEqual([
      "The test is declared in a loop the scan can't count; it is listed once, while the runner creates one test per pass.",
    ]);
  });
});

describe('Playwright forms that are rare but valid', () => {
  it('binds test from string import names, string keys and the module object', () => {
    const inventory = scanPlaywright(`
import { 'test' as base, mergeTests as merge } from '@playwright/test';
import * as pw from '@playwright/test';
import * as fixtures from './fixtures';
const { 'test': quoted, mergeTests, [dynamicKey]: unknown } = require('@playwright/test');
const euTest = pw.test.extend({ region: 'eu' });
const merged = mergeTests(euTest, quoted);
const helpers = { mergeTests: () => {} };
const notMerged = helpers.mergeTests(euTest);
const notExtended = pw.other();
const fromVariable = require(moduleName);
let pending;
base('trades in the US', async () => {});
quoted('trades from a string key', async () => {});
euTest('trades in the EU', async () => {});
merged('trades everywhere', async () => {});
notMerged('is not a test', async () => {});
fixtures.test('is not followed', async () => {});
`);
    expect(titles(inventory)).toEqual([
      'trades in the US',
      'trades from a string key',
      'trades in the EU',
      'trades everywhere',
    ]);
  });

  it('reads a describe with a dynamic title, details passed by spread, and odd tag values', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
import { AREA } from './areas';
const ISSUES = [{ type: 'issue', description: 'TRD-1' }, { type: 'issue', description: 'TRD-2' }];
test.describe(AREA, () => {
  test('keeps the order', ...DETAILS, async () => {});
  test('lists the issues', { annotation: ISSUES, tag: ['@orders', , '@risk'] }, async () => {});
  test('has a numeric tag', { tag: 42 }, async () => {});
});
`);
    expect(inventory.suites[0]).toMatchObject({ title: 'AREA', hasDynamicTitle: true });
    expect(testNamed(inventory, 'lists the issues')).toMatchObject({
      tags: ['@orders', '@risk'],
      annotations: [
        { type: 'issue', description: 'TRD-1', lineStart: 6 },
        { type: 'issue', description: 'TRD-2', lineStart: 6 },
      ],
    });
    expect(codes(inventory)).toEqual(['dynamic-title', 'unresolved-option', 'unresolved-tag']);
  });

  it('ignores calls through computed members and tags that are not templates', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test[method](timeout)('fills', async () => {});
test.each(cases)\`table\`('fills', async () => {});
tag\`template\`('fills', async () => {});
`);
    expect(inventory.tests).toEqual([]);
  });

  it('reads conditions guarded by ?? and switch cases', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test('routes the order', async ({ browserName }) => {
  process.env.BROKER ?? test.skip(true, 'no broker configured');
  switch (process.env.REGION) {
    case 'eu':
      test.fixme(browserName === 'webkit');
      break;
    default:
      test.fail();
  }
});
switch (process.env.SUITE) {
  case 'nightly':
    test('runs the nightly reconciliation', async () => {});
}
test('settles the trade', async () => {
  switch (process.env.CLEARING) {
    default:
      test.fixme();
  }
});
`);
    expect(inventory.tests.map((test) => [test.state, test.condition, test.isInCondition])).toEqual([
      ['skip', '(process.env.BROKER) == null', false],
      ['active', null, true],
      ['fixme', null, false],
    ]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('reads code in a catch block as conditional, with the catch clause as the condition', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test('streams quotes over IPv6', async ({ page }) => {
  try {
    await page.goto('http://[::1]:4173/quotes');
  } catch (error) {
    test.skip(true, 'no IPv6 on this machine');
  }
});
try {
  loadMarketCalendar();
} catch {
  test('falls back to the default calendar', async () => {});
}
`);
    expect(inventory.tests.map((test) => [test.state, test.condition, test.reason, test.isInCondition])).toEqual([
      ['skip', 'catch (error)', 'no IPv6 on this machine', false],
      ['active', null, null, true],
    ]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('negates the other cases for a switch default', () => {
    const test = onlyTest(
      scanPlaywright(`${PLAYWRIGHT_IMPORT}
test('routes by region', async () => {
  switch (process.env.REGION) {
    case 'eu':
    case 'uk':
      break;
    default:
      test.skip(true, 'only routed in Europe');
  }
});
`),
    );
    expect(test.condition).toBe("process.env.REGION !== 'eu' && process.env.REGION !== 'uk'");
  });
});

describe('Playwright local names', () => {
  it('does not take a local name that shadows test for the test object', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test.describe('order history', () => {
  for (const test of loadReport().tests) {
    test.results.push({ status: 'passed' });
  }
  function describeFill(test: { title: string }) {
    return test.title.toUpperCase();
  }
  test('lists filled orders', async () => {});
});
`);
    expect(titles(inventory)).toEqual(['lists filled orders']);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('ignores members that every function has, such as constructor', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
test.constructor('return this')();
test.describe.hasOwnProperty('only');
test('places a limit order', async () => {});
`);
    expect(titles(inventory)).toEqual(['places a limit order']);
    expect(codes(inventory)).toEqual(['invalid-chain', 'invalid-chain']);
  });

  it('follows a test object chosen by a condition', () => {
    const inventory = scanPlaywright(`import { test as base } from '@playwright/test';
const liveTest = base.extend({ broker: 'live' });
const test = process.env.BROKER_URL ? liveTest : base;
const replayTest = process.env.REPLAY_FILE ? replayFrom(process.env.REPLAY_FILE) : base;
test('sends an order to the broker', async ({ page }) => {});
replayTest('replays the opening auction', async ({ page }) => {});
`);
    expect(titles(inventory)).toEqual(['sends an order to the broker', 'replays the opening auction']);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('reads describe functions kept in a variable, also chosen by a condition', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
import * as playwright from '@playwright/test';
const serialDescribe = test.describe.serial;
const focusedSerial = serialDescribe.only;
const describeOnPlatform = process.env.PLATFORM ? test.describe.serial : test.describe;
const describeParallel = process.env.PLATFORM ? playwright.test.describe.parallel : test.describe.parallel.only;
const step = test.step;
const configure = test.describe.configure;
const describeOrHelper = process.env.PLATFORM ? test.describe : describeAccount;
serialDescribe('order ticket', () => {
  test('places a market order', async () => {});
});
focusedSerial('position sizing', () => {});
describeOnPlatform('table editor', () => {
  test('sorts rows by symbol', async () => {});
});
describeParallel('watchlists', () => {});
describeOrHelper('not a describe', () => {});
`);
    expect(inventory.suites.map((suite) => [suite.title, suite.isSerial, suite.isParallel, suite.isOnly])).toEqual([
      ['order ticket', true, false, false],
      ['position sizing', true, false, true],
      ['table editor', false, false, false],
      ['watchlists', false, true, false],
    ]);
    expect(inventory.tests.map((test) => test.fullName)).toEqual([
      'order ticket > places a market order',
      'table editor > sorts rows by symbol',
    ]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('reads members destructured from the test object as those members', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
const { beforeAll, beforeEach, afterEach, afterAll, describe, step, skip, fixme, expect: softExpect } = test;
const { serial } = test.describe;
const {
  describe: { parallel },
} = test;
const { only, ...members } = test;
describe('order ticket', () => {
  beforeAll(async () => {});
  beforeEach(async () => {});
  afterEach(async () => {});
  afterAll(async () => {});
  test('rejects a limit price far from the last trade', async () => {
    await step('enter the price', async () => {
      softExpect(1).toBe(1);
    });
  });
  skip('routes an iceberg order', async () => {});
  fixme('cancels a filled order', async () => {});
});
serial('position sizing', () => {
  test('caps the size at the account limit', async () => {});
});
parallel('watchlists', () => {
  test('adds a symbol', async () => {});
});
members.describe('risk limits', () => {
  members.beforeEach(async () => {});
  test('caps the position size', async () => {});
});
`);
    expect(inventory.tests.map((test) => [test.fullName, test.state, test.steps.length])).toEqual([
      ['order ticket > rejects a limit price far from the last trade', 'active', 1],
      ['order ticket > routes an iceberg order', 'skip', 0],
      ['order ticket > cancels a filled order', 'fixme', 0],
      ['position sizing > caps the size at the account limit', 'active', 0],
      ['watchlists > adds a symbol', 'active', 0],
      ['risk limits > caps the position size', 'active', 0],
    ]);
    expect(inventory.suites.map((suite) => [suite.title, suite.isSerial, suite.isParallel])).toEqual([
      ['order ticket', false, false],
      ['position sizing', true, false],
      ['watchlists', false, true],
      ['risk limits', false, false],
    ]);
    expect(inventory.suites[0].hooks).toMatchObject({ beforeAll: 1, beforeEach: 1, afterEach: 1, afterAll: 1 });
    expect(inventory.diagnostics).toEqual([]);
  });

  it('does not read a destructured name whose member is not known', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
const member = process.env.CI ? 'skip' : 'only';
const { [member]: onCi } = test;
const { describe: grouped = test.describe } = test;
const [first] = [test];
onCi('routes an iceberg order', async () => {});
grouped('position sizing', () => {});
first('cancels a filled order', async () => {});
`);
    expect(inventory.tests).toEqual([]);
    expect(inventory.suites).toEqual([]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('reads tests on the test object or describe a function in the file returns', () => {
    const inventory = scanPlaywright(`import { test as base } from '@playwright/test';
const liveTest = base.extend({ broker: 'live' });
const brokerTest = (venue: string) => (venue === 'live' ? liveTest : base);
function onDesk(desk: string) {
  return desk === 'equities' ? base.describe.serial : base.describe.parallel;
}
function routeTest(venue: string) {
  return { venue };
}
const quoteTest = (venue: string) => brokerTest(venue);
const deskSuite = (desk: string) => onDesk(desk);
const forDesk = (desk: string) => (venue: string) => base;
const blockTest = brokerTest('live');
onDesk('equities')('equities desk', () => {
  brokerTest('live')('sends an order', async ({ page }) => {});
  brokerTest('paper').skip('cancels an order', async ({ page }) => {});
  blockTest.extend({ size: 10_000 })('fills a block trade', async ({ page }) => {});
  // A function that returns what another one does is followed too; an object and a function's function are not tests.
  quoteTest('NYSE')('quotes NYSE', async ({ page }) => {});
  routeTest('NYSE')('routes to NYSE', async ({ page }) => {});
  forDesk('equities')('NYSE')('routes equities to NYSE', async ({ page }) => {});
});
deskSuite('bonds')('bonds desk', () => {
  base('prices a bond', async ({ page }) => {});
});
`);
    // As for a variable chosen by a condition, only the members every value has apply.
    expect(inventory.suites.map((suite) => [suite.title, suite.isSerial, suite.isParallel])).toEqual([
      ['equities desk', false, false],
      ['bonds desk', false, false],
    ]);
    expect(inventory.tests.map((test) => [test.fullName, test.state])).toEqual([
      ['equities desk > sends an order', 'active'],
      ['equities desk > cancels an order', 'skip'],
      ['equities desk > fills a block trade', 'active'],
      ['equities desk > quotes NYSE', 'active'],
      ['bonds desk > prices a bond', 'active'],
    ]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('reads calls on what an unknown function named like a test object returns, with one warning', () => {
    const inventory = scanPlaywright(`import { brokerTest, createVenue } from '@trading/playwright-utils';
brokerTest({ venue: 'NYSE' })('sends a live order', async ({ page }) => {});
brokerTest({ venue: 'NYSE' }).describe('live orders', () => {});
createVenue('NYSE')('opens the venue', async () => {});
`);
    expect(titles(inventory)).toEqual(['sends a live order']);
    expect(inventory.suites.map((suite) => suite.title)).toEqual(['live orders']);
    expect(inventory.diagnostics).toMatchObject([
      { code: 'local-test-object', lineStart: 2, source: "brokerTest({ venue: 'NYSE' })" },
    ]);
  });

  it('reads calls on a local test object created by a call it cannot follow, with one warning', () => {
    const inventory = scanPlaywright(`import { createBrokerTest } from '../support/broker';
const test = createBrokerTest({ venue: 'NASDAQ' });
test('fills a market order', async ({ page }) => {});
test.skip('fills a stop order', async ({ page }) => {});
const optionsTest = await createBrokerTest({ venue: 'CBOE' });
optionsTest('fills a covered call', checkCoveredCall);
`);
    expect(inventory.tests.map((test) => [test.title, test.state])).toEqual([
      ['fills a market order', 'active'],
      ['fills a stop order', 'skip'],
      ['fills a covered call', 'active'],
    ]);
    expect(inventory.diagnostics).toMatchObject([
      {
        code: 'local-test-object',
        lineStart: 2,
        message:
          "'test' is created by createBrokerTest({ venue: 'NASDAQ' }), which is not followed; calls shaped like tests are read as tests.",
        source: "createBrokerTest({ venue: 'NASDAQ' })",
      },
      { code: 'local-test-object', lineStart: 5 },
    ]);
  });

  it('does not read a local object as a test when its name or calls are not shaped like one', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
import { expectFill, createFillCheck } from '../support/fills';
const fillTest = createFillCheck();
const check = createFillCheck();
const it = (title: string, run: () => void) => run();
fillTest('AAPL', 100, 'filled', async () => {});
fillTest('AAPL', 100);
fillTest.expect('MSFT');
check('fills a market order', async () => {});
it('is a helper', () => {});
expectFill('AAPL', 100, 'filled', async () => {});
test('shows the fill price', async () => {});
`);
    expect(titles(inventory)).toEqual(['shows the fill price']);
    expect(inventory.diagnostics).toEqual([]);
  });
});

describe('Playwright states set in helper functions', () => {
  it('applies a helper skip only to the tests that call the helper, with the conditions around the call', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
function skipWithoutBroker() {
  test.skip(!process.env.BROKER_URL, 'needs a broker');
}
const skipOnWebkit = (browserName: string) => {
  if (process.env.CI) test.fixme(browserName === 'webkit', 'confirm dialog stays open');
};
function formatPrice(price: number) {
  return price.toFixed(2);
}
function quarantine() {
  test.fixme();
}
test('places an order', async () => {
  skipWithoutBroker();
});
test('shows the portfolio', async () => {
  formatPrice(187.5);
});
test('cancels an order', async ({ browserName }) => {
  if (process.env.REGION === 'eu') skipOnWebkit(browserName);
});
test('exports the order history', async () => {
  quarantine();
});
`);
    expect(
      inventory.tests.map((test) => [test.title, test.state, test.condition, test.reason, test.stateLine]),
    ).toEqual([
      ['places an order', 'skip', '!process.env.BROKER_URL', 'needs a broker', 3],
      ['shows the portfolio', 'active', null, null, null],
      [
        'cancels an order',
        'fixme',
        "process.env.REGION === 'eu' && process.env.CI && browserName === 'webkit'",
        'confirm dialog stays open',
        6,
      ],
      ['exports the order history', 'fixme', null, null, 12],
    ]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('applies a helper called in a hook to the tests the hook covers, and one called in a describe to the describe', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
function requireMarketHours() {
  test.skip(isMarketClosed(), 'market is closed');
}
function runInOrder() {
  test.describe.configure({ mode: 'serial' });
}
function failOnAndroid() {
  requireMarketHours();
  test.fail(process.env.DEVICE === 'android');
}
test.describe('alerts', () => {
  test.beforeEach(() => {
    requireMarketHours();
  });
  test('notifies above the price', async () => {});
});
test.describe('order lifecycle', () => {
  runInOrder();
  test('places the order', async () => {});
});
test.describe('fills', () => {
  test('fills on Android', async () => {
    failOnAndroid();
    runInOrder();
  });
});
`);
    expect(inventory.tests.map((test) => [test.fullName, test.state, test.condition, test.isSerial])).toEqual([
      ['alerts > notifies above the price', 'skip', 'isMarketClosed()', false],
      ['order lifecycle > places the order', 'active', null, true],
      ['fills > fills on Android', 'skip', 'isMarketClosed()', false],
    ]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('applies nothing from a helper no test calls or one the file exports, and says so', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
export function skipWithoutBroker() {
  test.skip(!process.env.BROKER_URL, 'needs a broker');
}
const fixmeOnWebkit = () => test.fixme(true);
function unusedConfigure() {
  test.describe.configure({ mode: 'parallel' });
}
function recursive() {
  recursive();
}
export const skipOnLinux = () => test.skip(process.platform === 'linux');
export const [firstHelper] = [() => test.skip()];
export { fixmeOnWebkit };
export { tradingTest } from '../fixtures';
export default function () {
  test.skip();
}
test('places an order', async () => {
  skipWithoutBroker();
  fixmeOnWebkit();
  recursive();
});
`);
    expect(onlyTest(inventory).state).toBe('active');
    expect(
      inventory.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.lineStart, diagnostic.message]),
    ).toEqual([
      [
        'state-in-helper',
        3,
        'test.skip() is in a function that is exported; it applies to the tests that call the function, so it is not applied here.',
      ],
      ['state-in-helper', 5, expect.stringContaining('test.fixme() is in a function that is exported')],
      ['state-in-helper', 7, expect.stringContaining('no test, hook or describe in the file calls')],
      ['state-in-helper', 12, expect.stringContaining('test.skip() is in a function that is exported')],
      ['state-in-helper', 13, expect.stringContaining('no test, hook or describe in the file calls')],
      ['state-in-helper', 17, expect.stringContaining('test.skip() is in a function that is exported')],
    ]);
  });
});

describe('Playwright tests declared in helper functions', () => {
  const REGISTERS =
    'The runner registers the test at each call of the function, in the describe around the call; it is listed once, where it is written.';

  it("records a helper's tests at each call, in the describe around it, and warns for one nothing calls", () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
function validatesQuantity(side: string) {
  test(\`\${side} rejects a zero quantity\`, async ({ orderTicket }) => {});
}
const legacyAlertTests = () => {
  test('creates a price alert', async () => {});
};
function buyingPowerTests() {
  test('shows the buying power', async () => {});
}
test.describe('buy orders', { tag: '@orders' }, () => {
  validatesQuantity('buy');
});
test.describe.skip('short sells', () => {
  validatesQuantity('short');
  buyingPowerTests();
});
`);
    expect(inventory.tests.map((test) => [test.fullName, test.lineStart, test.state, test.tags])).toEqual([
      ['creates a price alert', 6, 'active', []],
      ['buy orders > buy rejects a zero quantity', 3, 'active', ['@orders']],
      ['short sells > short rejects a zero quantity', 3, 'skip', []],
      ['short sells > shows the buying power', 9, 'skip', []],
    ]);
    const warnings = inventory.diagnostics.filter((diagnostic) => diagnostic.code === 'test-in-function');
    expect(warnings.map((diagnostic) => [diagnostic.level, diagnostic.lineStart, diagnostic.message])).toEqual([
      [
        'warning',
        6,
        `The test is declared in a function, and nothing in the file calls the function by name. ${REGISTERS}`,
      ],
    ]);
    expect(warnings[0].testId).toBe(testNamed(inventory, 'creates a price alert').id);
  });

  it('works out titles from the arguments of each call, through nested helpers and default values', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
function orderTests(side: string) {
  test.describe(\`\${side} orders\`, () => {
    quantityTests(side);
  });
}
function quantityTests(side: string, minimum = 1) {
  test(\`\${side} needs at least \${minimum} share\`, async () => {});
}
orderTests('buy');
if (process.env.SHORT_SELLING) orderTests('short');
`);
    expect(inventory.tests.map((test) => [test.fullName, test.isInCondition, test.hasDynamicTitle])).toEqual([
      ['buy orders > buy needs at least 1 share', false, false],
      ['short orders > short needs at least 1 share', true, false],
    ]);
    expect(inventory.suites.map((suite) => suite.title)).toEqual(['buy orders', 'short orders']);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('reports a fixed title in a loop as a duplicate, unless a describe in the loop varies the title path', () => {
    const repeated = scanPlaywright(`${PLAYWRIGHT_IMPORT}
for (const symbol of ['AAPL', 'MSFT']) {
  test('shows a quote', async () => {});
}
`);
    expect(repeated.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.level])).toEqual([
      ['duplicate-title', 'error'],
    ]);
    expect(onlyTest(repeated).state).toBe('notLoaded');
    const varied = scanPlaywright(`${PLAYWRIGHT_IMPORT}
for (const symbol of ['AAPL', 'MSFT']) {
  test.describe(\`\${symbol} quotes\`, () => {
    test('shows a quote', async () => {});
  });
}
`);
    expect(codes(varied)).toEqual(['dynamic-title']);
    expect(onlyTest(varied).state).toBe('active');
  });

  it('reports a helper that registers the same title twice, as Playwright refuses the file', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
function smokeTests(area = 'orders') {
  test(\`loads the \${area} page\`, async () => {});
}
smokeTests();
smokeTests();
`);
    expect(inventory.tests.map((test) => [test.title, test.state])).toEqual([
      ['loads the orders page', 'notLoaded'],
      ['loads the orders page', 'notLoaded'],
    ]);
    expect(codes(inventory)).toEqual(['duplicate-title']);
  });

  it('warns for an exported helper or one called from a test body, and records calls in a loop or through helpers', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
export function registerFillTests() {
  test('fills at the limit price', async () => {});
}
function quoteTests() {
  test('streams a quote', async () => {});
}
for (const venue of ['NASDAQ', 'NYSE']) quoteTests();
function cleanupTests() {
  test('cancels open orders', async () => {});
}
test('places an order', async () => {
  cleanupTests();
});
function sideTests() {
  function quantityTests() {
    test('rejects a zero quantity', async () => {});
  }
  quantityTests();
}
test.describe('buy orders', () => sideTests());
`);
    expect(
      inventory.diagnostics.map((diagnostic) => [
        diagnostic.code,
        diagnostic.lineStart,
        diagnostic.message.split('.')[0],
      ]),
    ).toEqual([
      ['test-in-function', 3, 'The test is declared in a function, and the file exports the function'],
      [
        'duplicate-title',
        6,
        'The test is declared in a loop with the same title on each pass, so Playwright fails to load the file and runs no tests at all',
      ],
      [
        'test-in-function',
        10,
        'The test is declared in a function, and the function is called in another place than where it is written',
      ],
    ]);
    expect(testNamed(inventory, 'streams a quote')).toMatchObject({ isInLoop: true, caseCount: 2 });
    expect(testNamed(inventory, 'rejects a zero quantity').suitePath).toEqual(['buy orders']);
  });

  it('stops at a helper that calls itself, and at helpers more than 16 calls deep', () => {
    const levels = Array.from(
      { length: 17 },
      (_, index) =>
        `function level${index + 1}() {\n  ${index < 16 ? `level${index + 2}();` : "test('still lists the deepest test', async () => {});"}\n}`,
    );
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
function retryTests() {
  test('retries a rejected order', async () => {});
  retryTests();
}
retryTests();
${levels.join('\n')}
level1();
`);
    expect(titles(inventory)).toEqual(['retries a rejected order', 'still lists the deepest test']);
    expect(inventory.diagnostics).toEqual([]);
  });

  // Each helper calls the next one ten times, so the innermost one is reached 10,000 times on five levels.
  const routes = (innermost: string, call: (level: number, index: number) => string) =>
    Array.from({ length: 5 }, (_, level) => {
      const body =
        level < 4 ? Array.from({ length: 10 }, (_, index) => call(level + 2, index)).join('\n  ') : innermost;
      return `function route${level + 1}(venue: string) {\n  ${body}\n}`;
    }).join('\n');

  // Over 4.8 s on the macOS Intel runner.
  it('stops following helper calls after 10,000 in a file, with one warning where it stops', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
${routes('test(`routes the order to ${venue}`, async () => {});', (level, index) => `route${level}(\`\${venue}.${index}\`);`)}
test.describe('order routing', () => {
  route1('NASDAQ');
  route1('LSE');
});
`);
    expect(inventory.tests.length).toBeGreaterThan(8_000);
    expect(inventory.tests.length).toBeLessThan(10_000);
    expect(inventory.tests[0].fullName).toBe('order routing > routes the order to NASDAQ.0.0.0.0');
    expect(inventory.tests.some((test) => test.title.includes('LSE'))).toBe(false);
    expect(inventory.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.message])).toEqual([
      [
        'test-in-function',
        "The file's helper functions are called more than 10,000 times, counting the calls inside them, so the scan stops following them here. Tests they register from here on are missing, or listed once where they are written.",
      ],
    ]);
  }, 20_000);

  it('applies the states of a helper reached many times from a test once for each condition, up to 10,000', () => {
    const skip = "test.skip(venue === 'LSE', 'The exchange is closed');";
    const sameConditions = scanPlaywright(`${PLAYWRIGHT_IMPORT}
${routes(skip, (level) => `route${level}(venue);`)}
test('fills a market order', async () => {
  route1('NASDAQ');
});
`);
    expect(onlyTest(sameConditions)).toMatchObject({ state: 'skip', condition: "venue === 'LSE'" });
    expect(sameConditions.diagnostics).toEqual([]);
    const eachCondition = scanPlaywright(`${PLAYWRIGHT_IMPORT}
${routes(skip, (level, index) => `if (session === ${index}) route${level}(venue);`)}
test('fills a market order', async () => {
  route1('NASDAQ');
});
`);
    expect(onlyTest(eachCondition).state).toBe('skip');
    expect(eachCondition.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.message])).toEqual([
      [
        'state-in-helper',
        'route1() calls helper functions more than 10,000 times, counting the calls inside them, so the states they set past that are not applied.',
      ],
    ]);
  });

  it('warns for a helper called only from tests, and for one nested in a helper nothing calls', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
function cleanupTests() {
  test('cancels open orders', async () => {});
}
test('places an order', async () => {
  cleanupTests();
});
test('closes a position', async () => {
  cleanupTests();
});
function unusedSuite() {
  function settlementTests() {
    test('settles a trade', async () => {});
  }
  settlementTests();
}
`);
    expect(inventory.diagnostics.map((diagnostic) => [diagnostic.lineStart, diagnostic.message.split('.')[0]])).toEqual(
      [
        [3, 'The test is declared in a function, and the function is called 2 times'],
        [13, 'The test is declared in a function, and nothing in the file calls the function by name'],
      ],
    );
  });

  it('lists a helper called from a describe in a function nothing calls where it is written, whichever comes first', () => {
    const settlementTests = `function settlementTests(cycle: string) {
  test.describe(\`\${cycle} cycle\`, () => {
    test('settles a trade', async () => {});
  });
}
`;
    const unusedSuite = `const unusedSuite = () => {
  test.describe('settlement', () => {
    settlementTests('T+1');
    test('books the commission', async () => {});
  });
};
`;
    const calledElsewhere = `The test is declared in a function, and the function is called in another place than where it is written. ${REGISTERS}`;
    const notCalled = `The test is declared in a function, and nothing in the file calls the function by name. ${REGISTERS}`;
    const warnings = (inventory: ReturnType<typeof scanPlaywright>) =>
      inventory.diagnostics
        .filter((diagnostic) => diagnostic.code === 'test-in-function')
        .map((diagnostic) => [diagnostic.lineStart, diagnostic.message]);
    const helperFirst = scanPlaywright(`${PLAYWRIGHT_IMPORT}\n${settlementTests}${unusedSuite}`);
    expect(helperFirst.tests.map((test) => [test.fullName, test.lineStart])).toEqual([
      ['`${cycle} cycle` > settles a trade', 4],
      ['settlement > books the commission', 10],
    ]);
    expect(warnings(helperFirst)).toEqual([
      [4, calledElsewhere],
      [10, notCalled],
    ]);
    const helperLast = scanPlaywright(`${PLAYWRIGHT_IMPORT}\n${unusedSuite}${settlementTests}`);
    expect(helperLast.tests.map((test) => [test.fullName, test.lineStart])).toEqual([
      ['settlement > books the commission', 5],
      ['`${cycle} cycle` > settles a trade', 10],
    ]);
    expect(warnings(helperLast)).toEqual([
      [5, notCalled],
      [10, calledElsewhere],
    ]);
  });

  it('does not warn for a helper called once where it is written, or for tests in a callback', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
function orderFormTests() {
  test('shows the order form', async () => {});
}
orderFormTests();
test.describe('alerts', () => {
  const alertTests = () => {
    test('creates a price alert', async () => {});
  };
  alertTests();
});
withPaperAccount(() => {
  test('places a paper order', async () => {});
});
`);
    expect(titles(inventory)).toEqual(['shows the order form', 'creates a price alert', 'places a paper order']);
    expect(inventory.diagnostics).toEqual([]);
  });
});

describe('Playwright values that could not be worked out', () => {
  it('reports details, spreads, locks and modes from imports, and keeps what it can read', () => {
    const inventory = scanPlaywright(
      `${PLAYWRIGHT_IMPORT}
import { DETAILS, SHARED, LOCKS, MODE, FIELDS } from './settings';
test('changes the base currency', DETAILS, async () => {});
test('closes a position', { ...SHARED, tag: '@risk', [FIELDS.lock]: 'portfolio' }, async () => {});
test('edits the settings', { lock: [LOCKS.settings, 'fx-rates'] }, async () => {});
test.describe('order lifecycle', () => {
  test.describe.configure(MODE);
  test.describe.configure({ mode: MODE.serial });
  test('places an order', async () => {});
});
`,
      { frameworkVersion: '1.63.0' },
    );
    expect(testNamed(inventory, 'closes a position').tags).toEqual(['@risk']);
    expect(testNamed(inventory, 'edits the settings').locks).toEqual(['fx-rates']);
    expect(inventory.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.message])).toEqual([
      [
        'unresolved-option',
        "Options object DETAILS comes from './settings' and could not be worked out; its tags, annotations and locks are missing.",
      ],
      [
        'unresolved-option',
        "Options object SHARED comes from './settings' and could not be worked out; its tags, annotations and locks are missing.",
      ],
      [
        'unresolved-option',
        "Options object [FIELDS.lock]: 'portfolio' comes from './settings' and could not be worked out; its tags, annotations and locks are missing.",
      ],
      [
        'unresolved-option',
        "Option lock: LOCKS.settings comes from './settings' and could not be worked out; the lock is missing.",
      ],
      [
        'unresolved-option',
        "Options object MODE comes from './settings' and could not be worked out; the mode is unknown.",
      ],
      [
        'unresolved-option',
        "Option mode: MODE.serial comes from './settings' and could not be worked out; the mode is unknown.",
      ],
    ]);
  });

  it('keeps the source text of a reason it cannot work out, as for titles', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
import { REASONS } from './reasons';
test('settles a trade', async () => {
  test.fixme(true, REASONS.settlement);
});
test.describe('margin calls', () => {
  test.skip(true, \`margin desk is closed \${new Date().getDay()}\`);
  test('liquidates', async () => {});
});
`);
    expect(inventory.tests.map((test) => [test.reason, test.hasDynamicReason])).toEqual([
      ['REASONS.settlement', true],
      ['`margin desk is closed ${new Date().getDay()}`', true],
    ]);
    expect(inventory.suites[0]).toMatchObject({
      reason: '`margin desk is closed ${new Date().getDay()}`',
      hasDynamicReason: true,
    });
    expect(inventory.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.message])).toEqual([
      [
        'dynamic-reason',
        "Reason REASONS.settlement comes from './reasons' and could not be worked out; the record uses its source text.",
      ],
      [
        'dynamic-reason',
        'Reason `margin desk is closed ${new Date().getDay()}` could not be worked out; the record uses its source text.',
      ],
    ]);
  });

  it('reads a call through a sequence, as bundlers write it', () => {
    const inventory = scanPlaywright(`${PLAYWRIGHT_IMPORT}
(0, test)('places a limit order', async () => {});
(0, test.describe)('alerts', () => {});
(setup(), test)('is not read', async () => {});
`);
    expect(titles(inventory)).toEqual(['places a limit order']);
    expect(inventory.suites.map((suite) => suite.title)).toEqual(['alerts']);
  });

  it('reads conditional retry rules in describe.configure from Playwright 1.66 and warns before 1.66', () => {
    const code = `${PLAYWRIGHT_IMPORT}
test.describe('live price stream', () => {
  test.describe.configure({
    retries: [
      { count: 3, condition: /Target crashed/ },
      { count: 1 },
      { count: 2, condition: /timeout/ },
    ],
  });
  test('reconnects after a drop', async () => {});
});
test.describe('order blotter', () => {
  test.describe.configure({ retries: [{ count: 2 }] });
  test('loads open orders', async () => {});
});
`;
    const from166 = scanPlaywright(code, { frameworkVersion: '1.66.0' });
    expect(from166.diagnostics).toEqual([]);
    expect(from166.suites[0]).toMatchObject({ retries: 3, retryCondition: '/Target crashed/, /timeout/' });
    expect(from166.tests[0]).toMatchObject({
      retries: 3,
      retryDelay: null,
      retryCondition: '/Target crashed/, /timeout/',
      retriesSource: 'suite',
    });
    expect(from166.tests[1]).toMatchObject({ retries: 2, retryCondition: null, retriesSource: 'suite' });

    const before166 = scanPlaywright(code, { frameworkVersion: '1.65.1' });
    expect(before166.tests[0]).toMatchObject({ retries: null, retryCondition: null, retriesSource: null });
    expect(before166.diagnostics.map((item) => item.code)).toEqual(['unresolved-option', 'unresolved-option']);
    expect(before166.diagnostics[0].message).toContain('which Playwright reads from 1.66');

    const malformed = scanPlaywright(
      `${PLAYWRIGHT_IMPORT}
test.describe('spread rules', () => {
  test.describe.configure({ retries: [...rules] });
  test('uses spread', async () => {});
});
test.describe('sparse rules', () => {
  test.describe.configure({ retries: [, { count: 1 }] });
  test('uses sparse', async () => {});
});
test.describe('unknown entry', () => {
  test.describe.configure({ retries: [rule] });
  test('uses unknown entry', async () => {});
});
test.describe('missing count', () => {
  test.describe.configure({ retries: [{ condition: /crash/ }] });
  test('misses count', async () => {});
});
test.describe('unknown count', () => {
  test.describe.configure({ retries: [{ count: process.env.RETRIES }] });
  test('uses unknown count', async () => {});
});
test.describe('unknown number', () => {
  test.describe.configure({ retries: process.env.RETRIES });
  test('uses unknown number', async () => {});
});
`,
      { frameworkVersion: '1.66.0' },
    );
    expect(malformed.tests.every((item) => item.retries === null)).toBe(true);
    expect(malformed.diagnostics.map((item) => item.code)).toEqual([
      'unresolved-option',
      'unresolved-option',
      'unresolved-option',
      'unresolved-option',
      'unresolved-option',
      'unresolved-option',
    ]);
  });
});
