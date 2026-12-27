import { describe, expect, it } from 'vitest';
import {
  buildAuditReport,
  diffFindings,
  diffInventories,
  evaluateAuditFailOn,
  formatAuditText,
  formatDiffSarif,
  formatSarif,
  type Inventory,
  type WorkspaceInventory,
} from '../src/index.ts';
import { scanCypress, scanNode, scanVitest } from './helpers.ts';

function vitest(body: string, before = ''): Inventory {
  return scanVitest(`import { assert, expect, test } from 'vitest';
import { fillOrder } from '../src/orders';
${before}
test('fills a limit order', async () => {
  const order = fillOrder({ symbol: 'AAPL', limit: 190 });
  ${body}
});
`);
}

function workspaceOf(inventory: Inventory): WorkspaceInventory {
  const { schemaVersion, tool, framework, summary } = inventory;
  return { schemaVersion, tool, frameworks: [framework], summary, inventories: [inventory] };
}

function matchers(inventory: Inventory): string[] {
  return inventory.tests[0].specificAssertions.map((item) => {
    expect(item).toMatch(/^[\w.()[\]]+:[0-9a-f]{8}$/);
    return item.slice(0, item.lastIndexOf(':'));
  });
}

const PRICE = 'expect(order.price).toBe(190);';

describe('specificAssertions', () => {
  it('lists what a test checks, leaving out weak and vacuous assertions', () => {
    expect(
      matchers(
        vitest(`
  ${PRICE}
  expect((order as any).symbol!).not.toBe('MSFT');
  await expect(settle(order)).resolves.toEqual({ fee: 1 });
  expect(order.status).to.be.a('string').and.to.include('fill');
  expect(order)[matcher](190);
  assert.equal(order.price, 190);
  const later = expect(order.price);
  expect(order.symbol).toBeDefined();
  expect(order.open).to.be.true;
  expect(true).toBe(true);
  expect(() => cancel(order)).toThrow();
  expect(() => cancel(order)).toThrow('filled');
  expect(() => cancel(order)).not.toThrow();
  expect(order).toMatchObject({});
  expect(order).toMatchObject({ price: 190 });
  assert.throws(() => cancel(order));
  assert.throws(() => cancel(order), /filled/);
`),
      ),
    ).toEqual([
      'toBe',
      'not.toBe',
      'resolves.toEqual',
      'to.be.a.and.to.include',
      '[]',
      'equal',
      'expect',
      'to.be.true',
      'toThrow',
      'not.toThrow',
      'toMatchObject',
      'throws',
    ]);
    expect(
      matchers(
        scanCypress(
          `it('shows the order', () => { cy.get('.row').should('have.text', 'AAPL').and('have.class', 'filled'); cy.get('.row').should('exist'); });`,
        ),
      ),
    ).toEqual(['and', 'should']);
    expect(
      matchers(
        scanNode(
          `import assert from 'node:assert';\nimport { test } from 'node:test';\ntest('fills', () => { assert.deepEqual(fill(), { price: 190 }); });`,
        ),
      ),
    ).toEqual(['deepEqual']);
  });

  it('gives the same check the same text, whatever is around it', () => {
    const [direct] = vitest(PRICE).tests[0].specificAssertions;
    expect(
      vitest(`if (order.price > 0) {\n    expect( order.price ).toBe(190) // filled\n  }`).tests[0].specificAssertions,
    ).toEqual([direct]);
    expect(vitest('checkPrice(order);', `const checkPrice = (order) => { ${PRICE} };`).tests[0]).toMatchObject({
      specificAssertions: [direct],
      assertionCount: 1,
    });
    expect(vitest('expect(order.price).toBe(191);').tests[0].specificAssertions).not.toEqual([direct]);
  });

  it('follows helpers, also from a test with assertions of its own, and names those it cannot follow', () => {
    const helpers = `
const checkPrice = (order) => { ${PRICE} };
const checkOrder = (order) => { checkPrice(order); expect(order.symbol).toBe('AAPL'); };
const tryPrice = (order) => { try { ${PRICE} } catch {} };
`;
    const both = vitest('checkOrder(order); checkOrder(order); expect(order).toEqual({});', helpers).tests[0];
    expect(both.assertionCount).toBe(1);
    expect(both.specificAssertions).toHaveLength(3);
    expect(vitest(`tryPrice(order); ${PRICE}`, helpers).tests[0]).toMatchObject({
      assertionCount: 1,
      ineffectiveAssertionCount: 1,
    });
    expect(vitest('tryPrice(order);', helpers).tests[0]).toMatchObject({
      assertionCount: 1,
      ineffectiveAssertionCount: 1,
      specificAssertions: [],
    });
    expect(vitest('if (false) checkOrder(order);', helpers).tests[0]).toMatchObject({
      ineffectiveAssertionCount: 2,
      specificAssertions: [],
    });
    expect(
      matchers(vitest('ticket.expectFilled(order); await desk.open(order); verifyTotals(1); (0, open)();')),
    ).toEqual(['expectFilled()', 'verifyTotals()']);
  });

  it('marks the assertions that run for each item of a list', () => {
    const helper = `const checkPrice = (order) => { ${PRICE} };`;
    for (const body of [
      `for (const lot of order.lots) expect(lot.price).toBe(190);`,
      `while (order.next()) { ${PRICE} }`,
      `order.lots.forEach((lot) => { expect(lot.price).toBe(190); });`,
      `for (const lot of order.lots) checkPrice(lot);`,
      `order.lots.forEach((lot) => checkPrice(lot));`,
    ]) {
      expect(matchers(vitest(body, helper))).toEqual(['each.toBe']);
    }
    expect(matchers(vitest('expect(order.lots.map((lot) => lot.price)).toEqual([190]);'))).toEqual(['toEqual']);
  });
});

describe('ineffectiveAssertionCount', () => {
  it.each([
    ['after a return', `return;\n${PRICE}`],
    ['after a throw', `throw new Error('later');\n${PRICE}`],
    ['if (false)', `if (false) { ${PRICE} }`],
    ['if (!true)', `if (!true) { ${PRICE} }`],
    ['if (0)', `if (0) ${PRICE}`],
    ['the else of if (true)', `if (true) { order.close(); } else { ${PRICE} }`],
    ['a constant choice', `false ? expect(order.price).toBe(190) : order.close();`],
    ['false &&', `false && expect(order.price).toBe(190);`],
    ['true ||', `true || expect(order.price).toBe(190);`],
    ['an empty catch', `try { ${PRICE} } catch {}`],
    ['a catch that logs', `try { ${PRICE} } catch (error) { ; console.log(error); }`],
    ['a catch that returns', `try { ${PRICE} } catch { return; }`],
    ['a catch that returns a constant', `try { ${PRICE} } catch { return false; }`],
  ])('counts an assertion that cannot fail the test: %s', (_name, body) => {
    expect(vitest(body).tests[0]).toMatchObject({
      assertionCount: 1,
      ineffectiveAssertionCount: 1,
      specificAssertions: [],
    });
  });

  it.each([
    ['before a return', `${PRICE}\nreturn;`],
    ['after a return in a branch', `if (order.open) return;\n${PRICE}`],
    ['if (true)', `if (true) { ${PRICE} }`],
    ['if (/AAPL/)', `if (/AAPL/) { ${PRICE} }`],
    ['a condition', `if (!order.open) { ${PRICE} } else { order.close(); }`],
    ['the else of a condition', `if (order.open) { order.close(); } else { ${PRICE} }`],
    ['true &&', `true && expect(order.price).toBe(190);`],
    ['false ||', `false || expect(order.price).toBe(190);`],
    ['null ??', `null ?? expect(order.price).toBe(190);`],
    ['the left of &&', `expect(order.price).toBe(190) && order.close();`],
    ['a condition &&', `order.open && expect(order.price).toBe(190);`],
    ['the test of an if', `if (expect(order.price).toBe(190)) order.close();`],
    ['a catch that throws', `try { ${PRICE} } catch (error) { throw error; }`],
    ['a catch that fails', `try { ${PRICE} } catch (error) { report(error); }`],
    ['a catch that keeps the error', `try { ${PRICE} } catch (error) { failure = error; }`],
    ['a catch that returns the error', `try { ${PRICE} } catch (error) { return error; }`],
    ['the catch itself', `try { order.close(); } catch { ${PRICE} }`],
    ['a finally', `try { ${PRICE} } finally { order.close(); }`],
    ['a retry', `for (let i = 0; i < 3; i++) { try { ${PRICE} return; } catch {} }`],
  ])('leaves an assertion that can: %s', (_name, body) => {
    expect(vitest(body).tests[0]).toMatchObject({ assertionCount: 1, ineffectiveAssertionCount: 0 });
  });

  it('is a finding of an audit', () => {
    const report = buildAuditReport(workspaceOf(vitest(`return;\n${PRICE}`)));
    expect(report.findings.ineffectiveAssertions).toMatchObject([
      { fullName: 'fills a limit order', detail: "1 can't fail" },
    ]);
    expect(evaluateAuditFailOn(report, 'any')).toEqual(['ineffective']);
    expect(formatAuditText(report)).toContain("Assertions that can't fail the test (1):");
  });

  it('is reported in SARIF, for a scan and a diff', () => {
    const one = vitest(`return;\n${PRICE}`);
    const two = vitest(`return;\n${PRICE}\n${PRICE}`);
    const messages = (log: ReturnType<typeof formatSarif>, rule: string) =>
      log.runs[0].results.filter((item) => item.ruleId === `test-inventory/${rule}`).map((item) => item.message.text);
    expect(messages(formatSarif(one), 'ineffective-assertion')).toEqual([
      'Test has 1 assertion that cannot fail it: fills a limit order',
    ]);
    expect(messages(formatSarif(two), 'ineffective-assertion')).toEqual([
      'Test has 2 assertions that cannot fail it: fills a limit order',
    ]);
    const none = scanVitest('');
    const rule = 'diff-ineffective-assertion';
    expect(messages(formatDiffSarif(diffInventories(none, one)), rule)).toEqual([
      'Added test has 1 assertion that cannot fail it: fills a limit order',
    ]);
    expect(messages(formatDiffSarif(diffInventories(none, two)), rule)).toEqual([
      'Added test has 2 assertions that cannot fail it: fills a limit order',
    ]);
    expect(messages(formatDiffSarif(diffInventories(vitest(PRICE), one)), rule)).toEqual([
      'Test has more assertions that cannot fail it (0 -> 1): fills a limit order',
    ]);
  });
});

describe('diffFindings', () => {
  const of = (before: Inventory, after: Inventory) =>
    diffFindings(diffInventories(before, after)).map(({ category, message }) => `${category}: ${message}`);

  it('says what a test lost, and what it gained that checks nothing', () => {
    expect(of(vitest(PRICE), vitest(`${PRICE}\nexpect(1).toBe(1);\nexpect(2).toBe(2);`))).toEqual([
      'assertions-weakened: The test checks less than before.',
      'vacuous: The test has 2 new assertions that always pass.',
    ]);
    const three = `${PRICE}\nexpect(order.symbol).toBe('AAPL');\nexpect(order.lots).toHaveLength(2);`;
    const two = `expect(order.price).toBe(191);\nexpect(order.symbol).toBe('MSFT');`;
    expect(of(vitest(three), vitest(two))).toEqual([]);
    expect(of(vitest(three), vitest(`${two}\nexpect(order.lots).toBeDefined();`))).toEqual([
      'assertions-weakened: The test checks less than before (lost toBe, toHaveLength).',
    ]);
    expect(of(vitest(three), vitest('expect(order.price).toBe(191);'))).toHaveLength(1);
  });

  it('finds retries and expected failures, also in SARIF', () => {
    const titled = (call: string) => scanVitest(`import { expect, test } from 'vitest';\n${call}\n`);
    const plain = titled("test('fills', () => { expect(fill()).toBe(1); });");
    const retried = titled("test('fills', { retry: 2 }, () => { expect(fill()).toBe(1); });");
    const more = titled("test('fills', { retry: 5 }, () => { expect(fill()).toBe(1); });");
    const failing = titled("test.fails('fills', () => { expect(fill()).toBe(1); });");
    expect(of(plain, retried)).toEqual(["retries-raised: The test's retries went from 0 to 2."]);
    expect(of(retried, more)).toEqual(["retries-raised: The test's retries went from 2 to 5."]);
    expect(of(more, plain)).toEqual([]);
    expect(of(plain, failing)).toEqual([
      'expected-to-fail: The test is now expected to fail, so it passes while the code is broken.',
    ]);
    expect(of(failing, failing)).toEqual([]);
    const rules = (before: Inventory, after: Inventory) =>
      formatDiffSarif(diffInventories(before, after)).runs[0].results.map((item) => item.message.text);
    expect(rules(plain, retried)).toEqual(['Test retries were raised (0 -> 2): fills']);
    expect(rules(retried, more)).toEqual(['Test retries were raised (2 -> 5): fills']);
    expect(rules(plain, failing)).toEqual(['Test is now expected to fail: fills']);
    const slower = { ...failing, tests: failing.tests.map((test) => ({ ...test, timeout: 1 })) };
    expect(rules(failing, slower)).toEqual([]);
  });

  it('compares no counts between versions that count differently', () => {
    const at = (inventory: Inventory, version: string) => ({ ...inventory, tool: { ...inventory.tool, version } });
    const weak = vitest('expect(1).toBe(1);');
    expect(of(at(vitest(PRICE), '0.19.0'), at(weak, '0.20.0'))).toEqual([]);
    // From 0.21 a describe's title is no longer part of the dependency hash.
    expect(of(at(vitest(PRICE), '0.20.0'), at(weak, '0.21.0'))).toEqual([]);
    expect(of(at(vitest(PRICE), '0.20.0'), at(weak, '0.20.4'))).toHaveLength(2);
    expect(of(at(vitest(PRICE), '0.21.0'), at(weak, '0.22.3'))).toHaveLength(2);
    const focused = { ...weak, tests: weak.tests.map((test) => ({ ...test, isOnly: true })) };
    expect(of(at(vitest(PRICE), '0.19.0'), at(focused, '0.20.0'))).toEqual([
      'focused: The test is focused with .only, so others may not run.',
    ]);
    expect(of(at(vitest(PRICE), '0.20.0'), at(scanVitest(''), '0.19.0'))).toEqual([
      'removed: The test was removed, and no other test checks what it did.',
    ]);
  });
});
