import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../src/cli.ts';
import { diffInventories, scan, scanSource, type TestRecord } from '../src/index.ts';
import { expectValidInventory } from './helpers.ts';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ti-assert-pkg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

function scanOne(
  code: string,
  framework: Parameters<typeof scanSource>[0]['framework'] = 'vitest',
  testPackages?: string[],
): TestRecord {
  const inventory = scanSource({
    code,
    relativeFilePath: 'tests/orders.test.ts',
    framework,
    testPackages,
  });
  expectValidInventory(inventory);
  expect(inventory.tests).toHaveLength(1);
  return inventory.tests[0];
}

describe('assertion quality classification', () => {
  it('detects vacuous expect assertions across literals, negations, matchers and reflexive references', () => {
    const test = scanOne(`
      import { expect, test } from 'vitest';
      test('checks vacuous trading assertions', () => {
        const order = { price: 100 };
        expect(true).toBe(true);
        expect(-5).toStrictEqual(-5);
        expect(+5).toEqual(5);
        expect('AAPL').toBe('AAPL');
        expect(null).toBe(null);
        expect(undefined).toBe(undefined);
        expect(1.5).toBeCloseTo(1.5);
        expect(true).not.toBe(false);
        expect(1).not.toEqual(2);
        expect('filled').toBeTruthy();
        expect(false).not.toBeTruthy();
        expect(0).toBeFalsy();
        expect(1).not.toBeFalsy();
        expect('AAPL').toBeDefined();
        expect(undefined).not.toBeDefined();
        expect(undefined).toBeUndefined();
        expect('AAPL').not.toBeUndefined();
        expect(null).toBeNull();
        expect('AAPL').not.toBeNull();
        expect(order.price).toBe(order.price);
        expect.soft(order.price).toEqual(order.price);
      });
    `);
    expect(test.hasAssertionCall).toBe(true);
    expect(test.assertionCount).toBe(21);
    expect(test.vacuousAssertionCount).toBe(21);
    expect(test.weakAssertionCount).toBe(0);
    expect(test.expectCount).toBe(21);
  });

  it('does not flag non-vacuous, call-based, async, polled, shadowed or non-primitive assertions as vacuous', () => {
    const test = scanOne(`
      import { expect, test } from 'vitest';
      test('checks non-vacuous trading assertions', async () => {
        const undefined = 'custom';
        const items = [100];
        const nextPrice = () => 100;
        const order = { price: 100 };
        expect(true).not.toBe(true);
        expect(order.price).not.toBe(order.price);
        expect(nextPrice()).toBe(nextPrice());
        expect(items[0]).toBe(items[0]);
        expect(undefined).toBeUndefined();
        expect(10n).toBe(10n);
        expect(/AAPL/).toEqual(/AAPL/);
        expect('AAPL').toContain('AA');
        expect(order.price).toBe(100);
        expect(...[order.price]).toBe(100);
        expect(order.price).toBe(...[100]);
        expect().toBe(100);
        expect(order.price).toBe();
        expect(order.price)[dynamicMatcher](100);
        expect(order.price).customChain.toBe(100);
        await expect(Promise.resolve(true)).resolves.toBe(true);
        await expect.poll(() => true).toBe(true);
        expect?.(true).toBe(true);
        expect(order.price).toBeCloseTo(100);
        expect(1).not.toBeCloseTo(2);
        expect(-order.price).toBe(-100);
        other().configure({ timeout: 1000 })(order.price);
        expect.configure({ timeout: 1000 });
      });
    `);
    expect(test.vacuousAssertionCount).toBe(0);
    expect(test.weakAssertionCount).toBe(0);
  });

  it('detects weak expect matchers, configured expect and Chai BDD chains', () => {
    const test = scanOne(`
      import { expect, test } from 'vitest';
      const strictExpect = expect.configure({ timeout: 2000 });
      test('checks weak trading assertions', async () => {
        const order = { id: 'ORD-1', price: 100 };
        expect(order.id).toBeDefined();
        expect(order.id).toBeTruthy();
        expect(order.id).toBeFalsy();
        expect(order).toBeInstanceOf(Object);
        expect(order.price).toBeTypeOf('number');
        expect(order.id).not.toBeNull();
        expect(order.id).not.toBeUndefined();
        expect(order.id).not.toBeFalsy();
        expect(order.price).not.toBeNaN();
        strictExpect(order.id).toBeDefined();
        expect.configure({ timeout: 1000 })(order.id).toBeTruthy();
        await expect(Promise.resolve(order.id)).resolves.toBeDefined();
        await expect.poll(() => order.id).toBeDefined();
        expect(order.id).to.be.equal(order.id);
        expect(order.id).not.toBeDefined();
        expect(order.id).toBeNull();
      });
    `);
    expect(test.assertionCount).toBe(16);
    expect(test.vacuousAssertionCount).toBe(1);
    expect(test.weakAssertionCount).toBe(13);
  });

  it('classifies node:assert and Chai assert calls for counts, weak checks and vacuous checks', () => {
    const nodeTest = scanOne(
      `
      import test from 'node:test';
      import assert, { strictEqual, ok } from 'node:assert/strict';
      test('validates order fill with node assert', () => {
        const order = { qty: 10 };
        assert(true);
        assert(order);
        assert(order.qty > 0);
        assert();
        ok(true);
        ok(order);
        strictEqual(1, 1);
        strictEqual(order.qty, order.qty);
        strictEqual(order.qty, 10);
        assert.notStrictEqual(1, 2);
        assert.notStrictEqual(order.qty, 0);
        assert.fail('unexpected state');
      });
      `,
      'node',
    );
    expect(nodeTest.hasAssertionCall).toBe(true);
    expect(nodeTest.assertionCount).toBe(12);
    expect(nodeTest.vacuousAssertionCount).toBe(5);
    expect(nodeTest.weakAssertionCount).toBe(3);

    const chaiTest = scanOne(
      `
      import { assert, test } from 'vitest';
      test('validates order fill with chai assert', () => {
        const order = { id: 'ORD-1', qty: 10 };
        assert.isTrue(true);
        assert.isFalse(false);
        assert.isNull(null);
        assert.isUndefined(undefined);
        assert.isDefined('ORD-1');
        assert.exists('ORD-1');
        assert.isNotOk(false);
        assert.isOk(true);
        assert.exists(order);
        assert.isDefined(order.id);
        assert.isOk(order.id);
        assert.instanceOf(order, Object);
        assert.typeOf(order.qty, 'number');
        assert.equal(order.qty, 10);
      });
      `,
      'vitest',
    );
    expect(chaiTest.assertionCount).toBe(14);
    expect(chaiTest.vacuousAssertionCount).toBe(8);
    expect(chaiTest.weakAssertionCount).toBe(5);
  });

  it('counts Cypress .should() and .and() chains and ignores shadowed cy', () => {
    const cyTest = scanOne(
      `
      it('displays filled order banner', () => {
        cy.get('[data-testid="order-status"]').should('contain', 'Filled').and('be.visible');
      });
      `,
      'cypress',
    );
    expect(cyTest.hasAssertionCall).toBe(true);
    expect(cyTest.assertionCount).toBe(2);
    expect(cyTest.weakAssertionCount).toBe(0);
    expect(cyTest.vacuousAssertionCount).toBe(0);

    const shadowed = scanOne(
      `
      it('uses local cy variable', () => {
        const cy = { should() {} };
        cy.should('not-cypress');
      });
      `,
      'cypress',
    );
    expect(shadowed.assertionCount).toBe(0);
  });
});

describe('diffInventories assertionsWeakened', () => {
  it('flags lost assertions, added vacuous assertions and replaced specific assertions, but not added weak guards', () => {
    const before = scanSource({
      code: `
        import { expect, test } from 'vitest';
        test('loses all assertions', () => { expect(price).toBe(100); });
        test('adds vacuous assertion', () => { expect(price).toBe(100); });
        test('replaces specific with weak', () => { expect(price).toBe(100); });
        test('adds weak guard alongside specific', () => { expect(price).toBe(100); });
      `,
      relativeFilePath: 'tests/pricing.test.ts',
      framework: 'vitest',
    });
    const after = scanSource({
      code: `
        import { expect, test } from 'vitest';
        test('loses all assertions', () => { computePrice(); });
        test('adds vacuous assertion', () => { expect(price).toBe(100); expect(true).toBe(true); });
        test('replaces specific with weak', () => { expect(price).toBeDefined(); });
        test('adds weak guard alongside specific', () => { expect(price).toBeDefined(); expect(price).toBe(100); });
      `,
      relativeFilePath: 'tests/pricing.test.ts',
      framework: 'vitest',
    });

    const diff = diffInventories(before, after);
    const kindsByTitle = Object.fromEntries(
      diff.changes.map((change) => [(change.after ?? change.before).title, change.kinds]),
    );
    expect(kindsByTitle['loses all assertions']).toContain('assertionsWeakened');
    expect(kindsByTitle['adds vacuous assertion']).toContain('assertionsWeakened');
    expect(kindsByTitle['replaces specific with weak']).toContain('assertionsWeakened');
    expect(kindsByTitle['adds weak guard alongside specific']).not.toContain('assertionsWeakened');
    expect(diff.summary.assertionsWeakened).toBe(3);
  });

  it('skips assertion count comparisons across tool versions and accepts older v1 records without the new keys', () => {
    const before = scanSource({
      code: `import { expect, test } from 'vitest'; test('checks quote', () => { expect(price).toBe(10); });`,
      relativeFilePath: 'tests/quote.test.ts',
      framework: 'vitest',
    });
    const after = scanSource({
      code: `import { expect, test } from 'vitest'; test('checks quote', () => { expect(price).toBeDefined(); });`,
      relativeFilePath: 'tests/quote.test.ts',
      framework: 'vitest',
    });
    const legacyBefore = {
      ...before,
      tool: { ...before.tool, version: '0.12.0' },
      tests: before.tests.map((record) => {
        const copy = { ...record } as Record<string, unknown>;
        delete copy.assertionCount;
        delete copy.weakAssertionCount;
        delete copy.vacuousAssertionCount;
        return copy;
      }),
    };
    const diff = diffInventories(legacyBefore as unknown as typeof before, after);
    expect(diff.hashesComparable).toBe(false);
    expect(diff.summary.assertionsWeakened).toBe(0);
  });
});

describe('testPackages option and --test-package CLI flag', () => {
  it('reads test and assertion exports from custom wrapper packages across frameworks', () => {
    const pw = scanOne(
      `
      import { test, expect } from '@nuxt/test-utils/playwright';
      test('renders order book', async ({ page }) => {
        await expect(page.getByText('AAPL')).toBeVisible();
      });
      `,
      'playwright',
      ['@nuxt/test-utils/playwright'],
    );
    expect(pw.title).toBe('renders order book');
    expect(pw.hasAssertionCall).toBe(true);
    expect(pw.assertionCount).toBe(1);

    const vitest = scanOne(
      `
      import { test, expect } from '@trading/vitest-kit';
      test('prices market order', () => {
        expect(order.total).toBe(250);
      });
      `,
      'vitest',
      ['@trading/vitest-kit'],
    );
    expect(vitest.title).toBe('prices market order');
    expect(vitest.assertionCount).toBe(1);

    const jestCjs = scanOne(
      `
      const { it, expect } = require('@fast-check/jest');
      it('preserves portfolio invariant', () => {
        expect(balance).toBe(1000);
      });
      `,
      'jest',
      ['@fast-check/jest'],
    );
    expect(jestCjs.title).toBe('preserves portfolio invariant');
    expect(jestCjs.assertionCount).toBe(1);

    // Works when overriding a normally mismatched source too.
    const overrideMismatch = scanOne(
      `
      import { test } from 'vitest';
      test('runs through playwright wrapper', async () => {});
      `,
      'playwright',
      ['vitest'],
    );
    expect(overrideMismatch.title).toBe('runs through playwright wrapper');
  });

  it('follows local re-exports of a --test-package in scan() and supports CLI --test-package', async () => {
    const root = makeTempProject();
    mkdirSync(path.join(root, 'tests'), { recursive: true });
    writeFileSync(
      path.join(root, 'tests/fixtures.ts'),
      `import { test as base, expect } from '@nuxt/test-utils/playwright';\nexport const test = base.extend({});\nexport { expect };\n`,
    );
    writeFileSync(
      path.join(root, 'tests/orders.spec.ts'),
      `import { test, expect } from './fixtures';\ntest('submits stop order', async () => {\n  expect(1).toBe(1);\n  expect.soft(order.id).toBeDefined();\n  await expect.poll(() => order.id).toBeTruthy();\n});\n`,
    );

    const inventory = await scan({
      root,
      framework: 'playwright',
      patterns: ['tests/*.spec.ts'],
      testPackages: ['@nuxt/test-utils/playwright'],
    });
    expect(inventory.diagnostics.filter((d) => d.level === 'error')).toEqual([]);
    expect(inventory.tests).toHaveLength(1);
    expect(inventory.tests[0].assertionCount).toBe(3);
    expect(inventory.tests[0].vacuousAssertionCount).toBe(1);
    expect(inventory.tests[0].weakAssertionCount).toBe(2);

    let out = '';
    let err = '';
    const capture = (target: 'out' | 'err') =>
      new Writable({
        write(chunk, _encoding, cb) {
          if (target === 'out') out += String(chunk);
          else err += String(chunk);
          cb();
        },
      });
    const code = await run(
      ['tests/*.spec.ts', '--root', root, '--framework', 'playwright', '--test-package', '@nuxt/test-utils/playwright'],
      { stdout: capture('out'), stderr: capture('err'), cwd: root },
    );
    expect(code).toBe(0);
    expect(err).toBe('');
    expect((JSON.parse(out) as { tests: unknown[] }).tests).toHaveLength(1);

    await expect(
      scan({ root, framework: 'playwright', patterns: ['tests/*.spec.ts'], testPackages: [''] }),
    ).rejects.toThrow(TypeError);
  });
});

describe('custom assertion helpers (--assertion-helper)', () => {
  it('recognizes bare identifiers, exact member chains and *.method wildcards in scanSource', () => {
    const code = `
      import { test } from 'vitest';
      test('verifies order execution through custom helpers', async () => {
        assertOrderFilled(order);
        ordersPage.expectFilled(order);
        getAlertsPage().expectBanner('Order filled');
        ordersPage[dynamicMethod]();
        assertOrderFilled?.(order);
        unrelatedHelper(order);
      });
    `;
    const withoutHelpers = scanSource({
      code,
      relativeFilePath: 'tests/orders.test.ts',
      framework: 'vitest',
    });
    expect(withoutHelpers.tests[0].assertionCount).toBe(0);
    expect(withoutHelpers.tests[0].hasAssertionCall).toBeNull();

    const withHelpers = scanSource({
      code,
      relativeFilePath: 'tests/orders.test.ts',
      framework: 'vitest',
      assertionHelpers: ['assertOrderFilled', 'ordersPage.expectFilled', '*.expectBanner'],
    });
    expectValidInventory(withHelpers);
    expect(withHelpers.tests[0].assertionCount).toBe(3);
    expect(withHelpers.tests[0].weakAssertionCount).toBe(0);
    expect(withHelpers.tests[0].vacuousAssertionCount).toBe(0);
    expect(withHelpers.tests[0].hasAssertionCall).toBe(true);
  });

  it('supports assertionHelpers in scan(), CLI --assertion-helper and rejects empty values', async () => {
    const root = makeTempProject();
    mkdirSync(path.join(root, 'tests'), { recursive: true });
    writeFileSync(
      path.join(root, 'tests/fills.test.ts'),
      `import { test } from 'vitest';\ntest('fills market order', () => {\n  assertOrderFilled('AAPL', 10);\n});\n`,
    );

    const inventory = await scan({
      root,
      framework: 'vitest',
      patterns: ['tests/*.test.ts'],
      assertionHelpers: ['assertOrderFilled'],
    });
    expect(inventory.tests[0].assertionCount).toBe(1);
    expect(inventory.tests[0].hasAssertionCall).toBe(true);

    let out = '';
    let err = '';
    const capture = (target: 'out' | 'err') =>
      new Writable({
        write(chunk, _encoding, cb) {
          if (target === 'out') out += String(chunk);
          else err += String(chunk);
          cb();
        },
      });
    const code = await run(
      ['tests/*.test.ts', '--root', root, '--framework', 'vitest', '--assertion-helper', 'assertOrderFilled'],
      { stdout: capture('out'), stderr: capture('err'), cwd: root },
    );
    expect(code).toBe(0);
    expect(err).toBe('');
    const parsed = JSON.parse(out) as { tests: TestRecord[] };
    expect(parsed.tests[0].assertionCount).toBe(1);
    expect(parsed.tests[0].hasAssertionCall).toBe(true);

    let badErr = '';
    const badCode = await run(['tests/*.test.ts', '--root', root, '--framework', 'vitest', '--assertion-helper', ''], {
      stdout: capture('out'),
      stderr: new Writable({
        write(chunk, _encoding, cb) {
          badErr += String(chunk);
          cb();
        },
      }),
      cwd: root,
    });
    expect(badCode).toBe(2);
    expect(badErr).toContain('--assertion-helper must be an array of assertion helper names.');
  });
});
