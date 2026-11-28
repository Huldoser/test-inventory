import { expect, it } from 'vitest';
import { scan, scanSource } from '../src/index.ts';
import { PLAYWRIGHT_PACKAGE, project } from './project.ts';

it('attributes waits to the calling test and keeps worker hooks separate', async () => {
  const root = project({
    'package.json': PLAYWRIGHT_PACKAGE,
    'support/quotes.ts': `export function settle(tab) { tab.waitForTimeout(1_000); }
export function unused(page) { page.waitForTimeout(999); }`,
    'quotes.spec.ts': `import { test } from '@playwright/test';
import * as quotes from './support/quotes';
function refresh(page) { quotes.settle(page); }
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await page.waitForTimeout(75); });
test.describe('streaming', () => {
  test('refreshes quotes', async ({ page: market }) => {
    async function unused() { await page.waitForTimeout(999); }
    await refresh(market); await refresh(market);
    await test.step('reloads prices', async () => { await market.waitForTimeout(50); });
    await test.step.skip('reloads archive', async () => { await page.waitForTimeout(999); });
    await market.waitForTimeout(delay);
  });
  test.afterEach(async ({ page }) => { await quotes.settle(page); });
});
test('closes the feed', async () => {});`,
  });
  const inventory = await scan({ root, framework: 'playwright', patterns: ['quotes.spec.ts'] });
  expect(inventory.tests.map((test) => test.fixedWaits)).toEqual([
    { perTestMs: 3050, sharedHookMs: 75, hasNonLiteral: true, hasVariableCount: false, traversalLimited: false },
    { perTestMs: 0, sharedHookMs: 75, hasNonLiteral: false, hasVariableCount: false, traversalLimited: false },
  ]);
});

it('merges recording settings by project and preserves conditional source', async () => {
  const root = project({
    'package.json': PLAYWRIGHT_PACKAGE,
    'quotes.spec.ts': "import { test } from '@playwright/test'; test('opens quotes', async () => {});",
    'playwright.config.ts': `export default {
      use: { trace: process.env.CI ? 'retain-on-failure' : 'off', video: { mode: 'on', size: { width: 800, height: 600 } } },
      projects: [{ name: 'desktop' }, { name: 'mobile', use: { trace: 'on', screenshot: 'only-on-failure' } }]
    };`,
  });
  const inventory = await scan({ root, framework: 'playwright', patterns: ['quotes.spec.ts'] });
  const video = { value: { mode: 'on', size: { width: 800, height: 600 } }, source: null };
  expect(inventory.configs[0].projects?.map((project) => project.recording)).toEqual([
    { trace: { value: null, source: "process.env.CI ? 'retain-on-failure' : 'off'" }, video, screenshot: null },
    { trace: { value: 'on', source: null }, video, screenshot: { value: 'only-on-failure', source: null } },
  ]);
});

it('counts imported callbacks, immediate calls and steps on a returned test object', async () => {
  const root = project({
    'package.json': PLAYWRIGHT_PACKAGE,
    'support/fills.ts': `import { test } from '@playwright/test';
function tradingTest() { return test; }
export const reset = async (fixtures) => fixtures.page.waitForTimeout(2);
export function fills({ page }) {
  (() => page.waitForTimeout(3))();
  tradingTest().step('fills order', () => page.waitForTimeout(5));
  page.waitForTimeout();
  const archive = { waitForTimeout: () => {} };
  archive.waitForTimeout(800);
}`,
    'fills.spec.ts': `import { test } from '@playwright/test';
import { reset, fills } from './support/fills';
test.afterEach(reset);
test('fills at the limit', fills);`,
  });
  const inventory = await scan({ root, framework: 'playwright', patterns: ['fills.spec.ts'] });
  expect(inventory.tests[0].fixedWaits).toEqual({
    perTestMs: 10,
    sharedHookMs: 0,
    hasNonLiteral: true,
    hasVariableCount: false,
    traversalLimited: false,
  });
});

it('flags recursive wait helpers and excludes uncalled class methods', () => {
  const inventory = scanSource({
    framework: 'playwright',
    relativeFilePath: 'quotes.spec.ts',
    code: `import { test } from '@playwright/test';
function poll(page) { page.waitForTimeout(15); if (moreQuotes()) poll(page); }
test('polls the order book', async ({ page }) => {
  class ArchivedQuotes { refresh() { page.waitForTimeout(500); } }
  poll(page);
});`,
  });
  expect(inventory.tests[0].fixedWaits).toEqual({
    perTestMs: 15,
    sharedHookMs: 0,
    hasNonLiteral: false,
    hasVariableCount: false,
    traversalLimited: true,
  });
});

it('keeps source for conditional object options and unknown project spreads', async () => {
  const root = project({
    'package.json': PLAYWRIGHT_PACKAGE,
    'quotes.spec.ts': "import { test } from '@playwright/test'; test('opens quotes', async () => {});",
    'playwright.config.ts': `export default {
      use: { trace: { mode: process.env.CI ? 'on' : 'off', snapshots: true } },
      projects: [{ name: 'desktop' }, { name: 'mobile', use: { ...presets[device], screenshot: 'off' } }]
    };`,
  });
  const inventory = await scan({ root, framework: 'playwright', patterns: ['quotes.spec.ts'] });
  const settings = inventory.configs[0].projects?.map((project) => project.recording);
  expect(settings).toEqual([
    {
      trace: { source: "{ mode: process.env.CI ? 'on' : 'off', snapshots: true }", value: null },
      video: null,
      screenshot: null,
    },
    {
      trace: { value: null, source: 'presets[device]' },
      video: { value: null, source: 'presets[device]' },
      screenshot: { value: 'off', source: null },
    },
  ]);
});

it('flags variable wait counts through calls and leaves out unreachable waits', () => {
  const { tests } = scanSource({
    framework: 'playwright',
    relativeFilePath: 'prices.spec.ts',
    code: `import { test } from '@playwright/test';
function settle(page) { page.waitForTimeout(30); return; page.waitForTimeout(500); }
test('refreshes prices', async ({page}) => { for (const quote of quotes) await settle(page); });
test.describe('live prices', () => {
  test.beforeEach(({page}) => { if (live) settle(page); });
  test('streams live prices', async () => {});
});
test('opens cached prices', async ({page}) => { await settle(page); });
test('queues fills', async ({page}) => { fills.map(Number).forEach(() => settle(page)); });
test.describe('after hours', () => {
  if (afterHours) test.afterEach(({page}) => settle(page));
  test('shows the closing price', async () => {});
});`,
  });
  expect(tests.map((t) => [t.fixedWaits?.perTestMs, t.fixedWaits?.hasVariableCount])).toEqual([
    [30, true],
    [30, true],
    [30, false],
    [30, true],
    [30, true],
  ]);
});
