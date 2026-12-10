import { describe, expect, it } from 'vitest';
import { diffInventories, scan, scanSource, type Framework, type TestRecord } from '../src/index.ts';
import { expectValidInventory } from './helpers.ts';
import { project } from './project.ts';

function scanOne(code: string, framework: Framework, relativeFilePath = 'tests/orders.test.ts'): TestRecord {
  const inventory = scanSource({ code, framework, relativeFilePath });
  expectValidInventory(inventory);
  expect(inventory.tests).toHaveLength(1);
  return inventory.tests[0];
}

describe('cross-runner fixed-wait detection', () => {
  it('counts Cypress numeric cy.wait() calls and ignores network alias waits and shadowed cy', () => {
    const test = scanOne(
      `
      const ORDER_ALIAS = '@createOrder';
      const ALIASES = { quotes: '@listQuotes' };
      const BATCH_ALIASES = ['@createOrder', '@listFills'];
      const SETTLE_MS = 100;
      it('submits limit order and waits for settlement', () => {
        const dynamicAlias = 'quotes';
        cy.intercept('POST', '/api/orders').as('createOrder');
        cy.visit('/orders').wait(250);
        cy.wait(500, { log: false });
        cy.wait(SETTLE_MS);
        cy.wait(2 * 100);
        cy.wait('@createOrder');
        cy.wait(\`@\${dynamicAlias}\`);
        cy.wait(['@createOrder', '@listFills']);
        cy.wait(ORDER_ALIAS);
        cy.wait(ALIASES.quotes);
        cy.wait(BATCH_ALIASES);
        cy.wait(-10);
        cy.wait(unknownDelay);
        cy.wait(...extraWaits);
        cy.wait();
        (() => {
          const cy = { wait: () => {} };
          cy.wait(999);
        })();
      });
      `,
      'cypress',
      'cypress/e2e/orders.cy.ts',
    );
    expect(test.fixedWaits).toEqual({
      perTestMs: 1050,
      sharedHookMs: 0,
      hasNonLiteral: true,
      hasVariableCount: false,
      traversalLimited: false,
    });
  });

  it('counts WebdriverIO browser.pause() and driver.pause() across globals, imports, members and helpers', () => {
    const test = scanOne(
      `
      import { browser } from '@wdio/globals';
      function settleSession(session, ms = 100) {
        session.pause(ms);
      }
      function checkShadowed() {
        const driver = { pause: () => {} };
        driver.pause(900);
        const nonReceiver = { pause: () => {} };
        nonReceiver.pause(800);
        getSession().pause(700);
      }
      it('waits for order book ticker', async () => {
        await browser.pause(300);
        await driver.pause(150);
        await ctx.browser.pause(50);
        await ctx.driver.pause(25);
        await settleSession(browser, 200);
        await settleSession(driver);
        await browser.pause(delayMs);
        checkShadowed();
      });
      `,
      'webdriverio',
      'test/specs/ticker.spec.ts',
    );
    expect(test.fixedWaits).toEqual({
      perTestMs: 825,
      sharedHookMs: 0,
      hasNonLiteral: true,
      hasVariableCount: false,
      traversalLimited: false,
    });
  });

  it('counts Bun.sleep(), Bun.sleepSync() and bun module imports while ignoring shadowed Bun', () => {
    const test = scanOne(
      `
      import { test } from 'bun:test';
      import { sleep, sleepSync } from 'bun';
      import * as bunRuntime from 'bun';
      function checkShadowed() {
        const Bun = { sleep: () => {} };
        Bun.sleep(999);
        const other = { sleep: () => {} };
        other.sleep(888);
        getRuntime().sleep(777);
      }
      test('throttles order submissions', async () => {
        await Bun.sleep(120);
        Bun.sleepSync(30);
        await sleep(50);
        sleepSync(20);
        await bunRuntime.sleep(80);
        await Bun.sleep(dynamicDate);
        checkShadowed();
      });
      `,
      'bun',
      'tests/throttle.test.ts',
    );
    expect(test.fixedWaits).toEqual({
      perTestMs: 300,
      sharedHookMs: 0,
      hasNonLiteral: true,
      hasVariableCount: false,
      traversalLimited: false,
    });
  });

  it('counts timers/promises setTimeout and util.promisify(setTimeout) across runners', () => {
    const nodeTest = scanOne(
      `
      import test from 'node:test';
      import { setTimeout as delay } from 'node:timers/promises';
      import timers from 'timers/promises';
      import * as timersNs from 'node:timers/promises';
      import { promisify } from 'node:util';
      import util from 'util';
      const sleep = promisify(setTimeout);
      const otherPromisify = promisify(otherFn);
      let uninitializedSleep;
      test('waits for clearing house retry', async () => {
        await delay(100);
        await timers.setTimeout(200);
        await timersNs.setTimeout(50);
        await sleep(75);
        await util.promisify(globalThis.setTimeout)(25);
        await otherPromisify(999);
        if (false) uninitializedSleep(999);
      });
      `,
      'node',
      'test/clearing.test.mjs',
    );
    expect(nodeTest.fixedWaits).toEqual({
      perTestMs: 450,
      sharedHookMs: 0,
      hasNonLiteral: false,
      hasVariableCount: false,
      traversalLimited: false,
    });

    const cjsNodeTest = scanOne(
      `
      const test = require('node:test');
      const { setTimeout: delay, [dynamicKey]: computedDelay, ...otherTimers } = require('node:timers/promises');
      const [arrayTimer] = require('node:timers/promises');
      const assert = require('node:assert/strict');
      const { rejects } = require('node:assert/strict');
      test('waits via CommonJS timers and checks unawaited rejects', async () => {
        await delay(1_000 * 2);
        await computedDelay(999);
        await arrayTimer(999);
        await otherTimers.setTimeout(999);
        assert.rejects(() => settleOrder('BAD'));
        rejects(() => settleOrder('BAD'));
      });
      `,
      'node',
      'test/clearing.test.cjs',
    );
    expect(cjsNodeTest.fixedWaits?.perTestMs).toBe(2000);
    expect(cjsNodeTest.unawaitedAssertionCount).toBe(2);
    expect(cjsNodeTest.assertionCount).toBe(2);
  });

  it('counts new Promise setTimeout sleeps, helper parameters, hooks and ignores non-sleep promises', async () => {
    const root = project({
      'package.json': JSON.stringify({ name: 'quote-feed', devDependencies: { vitest: '5.1.1' } }),
      'tests/support/sleep.ts': `export const pause = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));
export function pauseWithDefaultExpr(ms = getDefaultMs()) {
  return new Promise((resolve) => setTimeout(() => {
    const inner = () => { resolve(); };
    if (ready) { resolve(); }
  }, ms));
}`,
      'tests/feed.test.ts': `import { beforeAll, beforeEach, describe, test } from 'vitest';
import { pause, pauseWithDefaultExpr } from './support/sleep';
function waitWrapped(ms: number) {
  return new Promise((resolve) => {
    window.setTimeout(() => { resolve(undefined); }, ms);
  });
}
beforeAll(async () => {
  await pause(400);
});
describe('quote feed', () => {
  beforeEach(async () => {
    await pause();
  });
  test('flushes buffered quotes', async () => {
    await pause(250);
    await waitWrapped(100);
    await new globalThis.Promise((done) => {
      if (slow) globalThis.setTimeout(done, 50);
    });
    // Non-sleep promises and macrotask yields are ignored:
    await new Promise((r) => setTimeout(r));
    await new Promise((r) => setTimeout(() => { const r = () => {}; r(); }, 999));
    await new Promise((r) => setTimeout(otherCallback, 999));
    await new Promise((r) => setTimeout(handlers.done, 999));
    await new Promise((r) => setTimeout(...spreadArgs, 999));
    await new Promise((r) => { function unused() { r(); } setTimeout(() => { function nested() { r(); } }, 999); });
    await new Promise(() => {});
    await new Promise(({ resolve }) => setTimeout(resolve, 999));
    await new CustomPromise((r) => setTimeout(r, 999));
    await new (getPromiseCtor())((r) => setTimeout(r, 999));
    await new Promise(externalExecutor);
  });
  test('uses dynamic fallback delay', async () => {
    await pauseWithDefaultExpr();
  });
});`,
    });
    const inventory = await scan({ root, framework: 'vitest', patterns: ['tests/feed.test.ts'] });
    expectValidInventory(inventory);
    expect(inventory.tests.map((t) => [t.title, t.fixedWaits])).toEqual([
      [
        'flushes buffered quotes',
        { perTestMs: 550, sharedHookMs: 400, hasNonLiteral: false, hasVariableCount: true, traversalLimited: false },
      ],
      [
        'uses dynamic fallback delay',
        { perTestMs: 150, sharedHookMs: 400, hasNonLiteral: true, hasVariableCount: false, traversalLimited: false },
      ],
    ]);
  });

  it('tracks non-zero fixed waits across Jest, Mocha and Jasmine hooks and test bodies', () => {
    const jestTest = scanOne(
      `
      beforeAll(() => new Promise((r) => setTimeout(r, 60)));
      test('reconciles ledger', async () => {
        await new Promise((r) => setTimeout(r, 40));
      });
      `,
      'jest',
    );
    expect(jestTest.fixedWaits?.perTestMs).toBe(40);
    expect(jestTest.fixedWaits?.sharedHookMs).toBe(60);

    const mochaTest = scanOne(
      `
      it('replays fix log', async () => {
        await new Promise((r) => setTimeout(r, 90));
      });
      `,
      'mocha',
    );
    expect(mochaTest.fixedWaits?.perTestMs).toBe(90);

    const jasmineTest = scanOne(
      `
      it('computes margin schedule', async () => {
        await new Promise((r) => setTimeout(r, 70));
      });
      `,
      'jasmine',
    );
    expect(jasmineTest.fixedWaits?.perTestMs).toBe(70);
  });
});

describe('unawaited async assertion detection', () => {
  it('flags unawaited Playwright web-first, poll, resolves/rejects and soft assertions while ignoring sync and handled calls', () => {
    const test = scanOne(
      `
      import { test, expect } from '@playwright/test';
      const strictExpect = expect.configure({ timeout: 2000 });
      test('verifies order ticket state', async ({ page }) => {
        const badge = page.getByTestId('order-status');
        expect(badge).toBeVisible();
        expect(badge).not.toBeHidden();
        expect.soft(page).toHaveURL('/orders');
        strictExpect(badge).toHaveText('Filled') as unknown;
        expect.poll(() => order.status).toBe('filled');
        expect(submitOrder()).resolves.toEqual({ status: 'filled' });
        expect(cancelOrder()).rejects.toThrow('closed');
        await test.step('checks api response', async () => {
          if (ready) expect(response).toBeOK();
          isMobile ? expect(mobileBtn).toBeVisible() : expect(desktopBtn).toBeVisible();
          hasError && expect(banner).toBeVisible();
          expect(badge).toHaveText('Filled'), expect(badge).toBeEnabled();
        });
        // Properly handled or synchronous assertions must not be flagged:
        await (isMobile ? expect(mobileBtn).toBeVisible() : expect(desktopBtn).toBeVisible());
        await expect(badge).toBeVisible();
        const pending = expect(badge).toHaveText('Filled');
        await Promise.all([expect(badge).toBeVisible(), pending]);
        expect(submitOrder()).resolves.toBe('ok').catch(() => {});
        void expect(badge).toBeVisible();
        expect(order.qty).toBe(10);
        expect(badge).toBeVisible?.();
        return expect(badge).toBeEnabled();
      });
      `,
      'playwright',
      'tests/ticket.spec.ts',
    );
    expect(test.unawaitedAssertionCount).toBe(13);
  });

  it('flags unawaited resolves/rejects, poll, element and toMatchFileSnapshot in Vitest without flagging sync jest-dom matchers', () => {
    const test = scanOne(
      `
      import { expect, test } from 'vitest';
      test('checks browser and async matchers', async () => {
        expect(fetchQuote('AAPL')).resolves.toBe(187.5);
        expect(fetchQuote('BAD')).rejects.toThrow();
        expect.poll(() => quote.price).toBe(187.5);
        expect.element(page.getByText('AAPL')).toBeVisible();
        expect(snapshotText).toMatchFileSnapshot('quote.snap');
        // Synchronous jest-dom and generic matchers are not async in Vitest:
        expect(element).toBeVisible();
        expect(element).toHaveTextContent('AAPL');
        expect(quote.price).toBe(187.5);
        await expect(fetchQuote('AAPL')).resolves.toBe(187.5);
        await expect.element(page.getByText('AAPL')).toBeVisible();
      });
      `,
      'vitest',
    );
    expect(test.unawaitedAssertionCount).toBe(5);

    const arrowReturn = scanOne(
      `
      import { expect, test } from 'vitest';
      test('returns promise from concise arrow', () => expect(fetchQuote('AAPL')).resolves.toBe(187.5));
      `,
      'vitest',
    );
    expect(arrowReturn.unawaitedAssertionCount).toBe(0);

    const ctxExpect = scanOne(
      `
      import { test } from 'vitest';
      test('checks context-bound expect.element', async ({ expect }) => {
        expect.element(page.getByText('AAPL')).toBeVisible();
      });
      `,
      'vitest',
    );
    expect(ctxExpect.unawaitedAssertionCount).toBe(1);
  });

  it('flags unawaited node:assert rejects/doesNotReject, WebdriverIO async matchers and Jasmine expectAsync', () => {
    const nodeTest = scanOne(
      `
      import test from 'node:test';
      import assert, { rejects, doesNotReject } from 'node:assert/strict';
      test('checks async settlement errors', async () => {
        assert.rejects(() => settleOrder('BAD'));
        assert.doesNotReject(() => settleOrder('AAPL'));
        rejects(() => settleOrder('BAD'));
        doesNotReject(() => settleOrder('AAPL'));
        await assert.rejects(() => settleOrder('BAD'));
        assert.strictEqual(1, 1);
      });
      `,
      'node',
      'test/settlement.test.mjs',
    );
    expect(nodeTest.unawaitedAssertionCount).toBe(4);

    const wdioTest = scanOne(
      `
      it('displays live quote panel', async () => {
        expect(panel).toBeDisplayed();
        expect(browser).toHaveUrl('https://trading.example/quotes');
        expect(browser).toHaveUrlContaining('/quotes');
        await expect(panel).toBeDisplayed();
        expect(panelCount).toBe(2);
      });
      `,
      'webdriverio',
      'test/specs/panel.spec.ts',
    );
    expect(wdioTest.unawaitedAssertionCount).toBe(3);

    const jasmineTest = scanOne(
      `
      it('resolves order fill', async () => {
        expectAsync(fillPromise).toBeResolvedTo(100);
        expectAsync(fillPromise).not.toBeRejected();
        await expectAsync(fillPromise).toBeResolved();
        expect(100).toBe(100);
        (() => {
          const expectAsync = () => ({ toBeResolved: () => {} });
          expectAsync(fillPromise).toBeResolved();
          expectAsync(fillPromise)[dynamicMatcher]();
        })();
        otherFn.toBeResolved();
      });
      `,
      'jasmine',
      'spec/fill.spec.js',
    );
    expect(jasmineTest.unawaitedAssertionCount).toBe(2);
    expect(jasmineTest.assertionCount).toBe(4);
    expect(jasmineTest.hasAssertionCall).toBe(true);

    const mochaChaiPromised = scanOne(
      `
      import { expect } from 'chai';
      it('settles async fill with chai-as-promised', async () => {
        expect(submitOrder()).to.eventually.equal('filled');
        await expect(submitOrder()).to.eventually.equal('filled');
      });
      `,
      'mocha',
      'test/fill.spec.ts',
    );
    expect(mochaChaiPromised.unawaitedAssertionCount).toBe(1);
    expect(mochaChaiPromised.vacuousAssertionCount).toBe(0);

    const jestTest = scanOne(
      `
      test('rejects invalid ticker', async () => {
        expect(submitOrder('INVALID')).rejects.toThrow('unknown ticker');
        expect(element).toBeVisible();
      });
      `,
      'jest',
    );
    expect(jestTest.unawaitedAssertionCount).toBe(1);
  });

  it('tracks unawaitedAssertionCount and fixedWaits cleanly in diffInventories and handles legacy scans', () => {
    const before = scanSource({
      code: `
        import { expect, test } from 'vitest';
        test('submits limit order', async () => {
          await expect(submitOrder()).resolves.toBe('filled');
        });
      `,
      relativeFilePath: 'tests/orders.test.ts',
      framework: 'vitest',
    });
    const after = scanSource({
      code: `
        import { expect, test } from 'vitest';
        test('submits limit order', async () => {
          await new Promise((r) => setTimeout(r, 200));
          expect(submitOrder()).resolves.toBe('filled');
        });
      `,
      relativeFilePath: 'tests/orders.test.ts',
      framework: 'vitest',
    });
    const diff = diffInventories(before, after);
    expect(diff.changes).toHaveLength(1);
    expect(diff.changes[0].changedFields).toContain('unawaitedAssertionCount');
    expect(diff.changes[0].changedFields).toContain('fixedWaits');

    const legacyBefore = {
      ...before,
      tool: { ...before.tool, version: '0.12.0' },
      tests: before.tests.map((record) => {
        const copy = { ...record } as Record<string, unknown>;
        delete copy.unawaitedAssertionCount;
        copy.fixedWaits = null;
        return copy;
      }),
    };
    const crossVersion = diffInventories(legacyBefore as unknown as typeof before, after);
    expect(crossVersion.hashesComparable).toBe(false);
    expect(crossVersion.changes).toHaveLength(0);
  });
});
