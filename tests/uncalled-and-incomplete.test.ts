import { describe, expect, it } from 'vitest';
import { scanSource, type TestRecord } from '../src/index.ts';

function vitest(body: string, module = ''): TestRecord {
  const code = `import { expect, test } from 'vitest';\n${module}\ntest('fills a limit order', async () => {\n${body}\n});\n`;
  return scanSource({ code, relativeFilePath: 'tests/orders.test.ts', framework: 'vitest' }).tests[0];
}

const FILLED = "expect(order.status).toBe('filled');";
const checks = ({ assertionCount, specificAssertions }: TestRecord) => [assertionCount, specificAssertions.length];

describe('a function written in a test', () => {
  it.each([
    ['is kept in a constant', `const later = () => { ${FILLED} };`],
    ['is a function expression', `const later = function () { ${FILLED} };`],
    ['has a type', `const later = (() => { ${FILLED} }) as Check;`],
    ['only calls itself', `const later = () => { ${FILLED} later(); };`],
    ['is a declaration', `function later() { ${FILLED} }`],
    ['is a statement', `() => { ${FILLED} };`],
  ])('checks nothing when nothing uses it and it %s', (_, body) => {
    expect(vitest(body)).toMatchObject({ hasAssertionCall: false, assertionCount: 0, specificAssertions: [] });
  });

  it.each([
    ['called', `const check = () => { ${FILLED} };\ncheck();`],
    ['given to another function', `const check = () => { ${FILLED} };\nfeed.on('fill', check);`],
    ['written where it is given', `feed.on('fill', () => { ${FILLED} });`],
    ['a member of an object', `feed.subscribe({ next: (order) => { ${FILLED} } });`],
    ['assigned to a property', `feed.onFill = () => { ${FILLED} };`],
    ['returned', `return () => { ${FILLED} };`],
    ['run in place', `(() => { ${FILLED} })();`],
    ['taken apart', `const { check } = { check: () => { ${FILLED} } };`],
  ])('counts when it is %s', (_, body) => {
    const found = vitest(body);
    expect(found.assertionCount).toBe(1);
    expect(new Set(found.specificAssertions).size).toBe(1);
  });

  it('is not followed into the helpers it would call', () => {
    const module = `const verify = () => { ${FILLED} };\n`;
    expect(checks(vitest('const later = () => { verify(); };\nexpect(order.id).toBe(7);', module))).toEqual([1, 1]);
    expect(checks(vitest('const now = () => { verify(); };\nnow();\nexpect(order.id).toBe(7);', module))).toEqual([
      1, 2,
    ]);
    const nested = `const verify = () => { const later = () => { ${FILLED} }; };\n`;
    expect(checks(vitest('verify();', nested))).toEqual([0, 0]);
  });
});

describe('an assertion that stops before its matcher', () => {
  it.each([
    'expect(order).not;',
    'expect(order).to.be;',
    'expect(order).to.have.deep;',
    '(expect(order).not as unknown);',
    'await expect(order).resolves;',
    'void expect(order).not;',
    'expect(order);',
    'orders.forEach((order) => expect(order));',
    'orders.forEach((order) => (expect(order)));',
    'orders.forEach((order) => expect(order).not);',
  ])('always passes: %s', (body) => {
    expect(vitest(body)).toMatchObject({ assertionCount: 1, vacuousAssertionCount: 1, specificAssertions: [] });
  });

  it.each([
    'const status = expect(order.status).not;\nstatus.toBe("rejected");',
    'verify(expect(order).not);',
    'return expect(order).resolves;',
    'expect(order).to.have.property("price");',
    'expect(order).to.deep.equal(FILLED);',
    'orders.map((order) => expect(order));',
    'verify((order) => expect(order));',
    'const check = (order) => expect(order);\ncheck(order).toBe(FILLED);',
  ])('may get it later, or has it: %s', (body) => {
    expect(vitest(body).vacuousAssertionCount).toBe(0);
  });
});

describe('a helper called by a test with an assertion of its own', () => {
  const HELPERS = `
const verify = (order) => {
  expect(true).toBe(true);
  expect(order.fill()).resolves.toBe(1);
  try { ${FILLED} } catch {}
};
`;
  const FAULTS = { vacuousAssertionCount: 1, unawaitedAssertionCount: 1, ineffectiveAssertionCount: 1 };

  it('adds its faults to those of the test, but not to what the test itself asserts', () => {
    expect(vitest('verify(order);', HELPERS)).toMatchObject({ assertionCount: 3, ...FAULTS });
    expect(vitest('expect(order.id).toBe(7);\nverify(order);\nverify(order);', HELPERS)).toMatchObject({
      assertionCount: 1,
      expectCount: 1,
      weakAssertionCount: 0,
      ...FAULTS,
    });
  });

  it('has its faults counted once when it is written in the test, or in another helper', () => {
    expect(vitest(`${HELPERS}\nverify(order);\nexpect(order.id).toBe(7);`)).toMatchObject({
      assertionCount: 4,
      ...FAULTS,
    });
    const outer = `const verifyAll = (orders) => { ${HELPERS} orders.forEach(verify); verify(orders[0]); };\n`;
    expect(vitest('verifyAll(orders);\nexpect(orders).toHaveLength(2);', outer)).toMatchObject(FAULTS);
  });
});
