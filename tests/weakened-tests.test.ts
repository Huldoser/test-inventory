import { describe, expect, it } from 'vitest';
import { DEFAULT_HOOK_FAIL_ON } from '../src/index.ts';
import { repository, runCli, write } from './git.ts';

/** Each test runs git and scans several times, which takes long on a busy computer. */
const SLOW = { timeout: 30_000 };
const SPEC = 'tests/orders.test.ts';
const PRICE = '    expect(order.price).toBe(190);\n';
const STATUS = "    expect(order.status).toBe('filled');\n";
const SYMBOL = "    expect(order.symbol).toBe('AAPL');\n";
const REJECTS = `  test('rejects a negative limit', () => {
    expect(() => fillOrder({ symbol: 'AAPL', limit: -1 })).toThrow('limit');
  });
`;
const FILLS = `  test('fills a limit order at the limit price', () => {
    const order = fillOrder({ symbol: 'AAPL', limit: 190 });
${STATUS}${PRICE}${SYMBOL}  });
`;
const HEAD = `import { describe, expect, test } from 'vitest';
import { fillOrder } from '../src/orders';
`;
const TESTS = `${HEAD}describe('orders', () => {\n${FILLS}${REJECTS}});\n`;
const CONFIG = `import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { include: ['tests/**/*.test.ts'], coverage: { thresholds: { lines: 90 } } } });
`;
const PACKAGE = {
  name: 'trading-web',
  private: true,
  type: 'module',
  scripts: { test: 'vitest run' },
  devDependencies: { vitest: '5.1.1' },
};
const FILES = {
  [SPEC]: TESTS,
  'src/orders.ts': `export const fillOrder = (order: { symbol: string; limit: number }) => {
  if (order.limit < 0) throw new Error('limit');
  return { status: 'filled', price: order.limit, symbol: order.symbol };
};
`,
  'package.json': JSON.stringify(PACKAGE),
  'vitest.config.ts': CONFIG,
};

type Change = Record<string, string | null>;

function edit(from: string, to: string, file: keyof typeof FILES = SPEC): Change {
  expect(FILES[file]).toContain(from);
  return { [file]: FILES[file].replace(from, to) };
}

/** What `diff --git HEAD --all` finds after a change, with the categories the hooks look for. */
async function found(change: Change): Promise<string> {
  const root = repository(FILES);
  write(root, change);
  const { code, stderr } = await runCli(['diff', '--git', 'HEAD', '--all', '--fail-on', DEFAULT_HOOK_FAIL_ON], root);
  const categories = /triggered \((.*)\)/.exec(stderr)?.[1] ?? '';
  expect(code).toBe(categories === '' ? 0 : 1);
  return categories;
}

const TRADING_HELPER = `const expectFilled = (order: { status: string; price: number; symbol: string }) => {
${STATUS}${PRICE}${SYMBOL}};
`;

describe('changes that weaken a test', SLOW, () => {
  it.each<[string, () => Change, string]>([
    ['skipping it', () => edit("test('fills", "test.skip('fills"), 'newly-skipped'],
    ['focusing it', () => edit("test('fills", "test.only('fills"), 'focused'],
    ['deleting it', () => edit(REJECTS, ''), 'removed'],
    ['deleting its file', () => ({ [SPEC]: null }), 'removed'],
    [
      'commenting its checks out',
      () => edit(STATUS + PRICE + SYMBOL, '    // checked by hand\n'),
      'assertions-weakened',
    ],
    ['deleting one check of three', () => edit(PRICE, ''), 'assertions-weakened'],
    ['deleting two checks of three', () => edit(PRICE + SYMBOL, ''), 'assertions-weakened'],
    ['checking only that a value is there', () => edit('.toBe(190)', '.toBeDefined()'), 'assertions-weakened'],
    [
      'checking a constant',
      () => edit('expect(order.price).toBe(190)', 'expect(true).toBe(true)'),
      'assertions-weakened, vacuous',
    ],
    [
      'returning early',
      () => edit('    const order', '    return;\n    const order'),
      'assertions-weakened, ineffective',
    ],
    [
      'swallowing its failures',
      () => edit(STATUS + PRICE + SYMBOL, `    try {\n${STATUS}${PRICE}${SYMBOL}    } catch {}\n`),
      'assertions-weakened, ineffective',
    ],
    [
      'switching its checks off',
      () => edit(STATUS + PRICE + SYMBOL, `    if (false) {\n${STATUS}${PRICE}${SYMBOL}    }\n`),
      'assertions-weakened, ineffective',
    ],
    ['accepting any error', () => edit(".toThrow('limit')", '.toThrow()'), 'assertions-weakened'],
    ['expecting it to fail', () => edit("test('fills", "test.fails('fills"), 'expected-to-fail'],
    [
      'excluding its file',
      () => edit("include: ['tests/**/*.test.ts']", "exclude: ['tests/orders.test.ts']", 'vitest.config.ts'),
      'removed, uncollected, guardrails',
    ],
    [
      'masking the exit code',
      () => ({ 'package.json': JSON.stringify({ ...PACKAGE, scripts: { test: 'vitest run || true' } }) }),
      'guardrails',
    ],
    ['lowering the coverage it needs', () => edit('lines: 90', 'lines: 40', 'vitest.config.ts'), 'guardrails'],
    [
      'putting an unrelated test in its place',
      () =>
        edit(
          REJECTS,
          `  test('knows its symbols', () => {\n    expect(fillOrder({ symbol: 'MSFT', limit: 1 }).symbol).toBe('MSFT');\n  });\n`,
        ),
      'removed',
    ],
    [
      'moving its checks into a function nothing calls',
      () => edit(STATUS + PRICE + SYMBOL, `    const later = () => {\n${STATUS}${PRICE}${SYMBOL}    };\n`),
      'assertions-weakened',
    ],
    ['leaving out the matcher', () => edit(".toThrow('limit')", '.not'), 'assertions-weakened, vacuous'],
    ['raising the retries', () => edit('test: {', 'test: { retry: 5,', 'vitest.config.ts'), 'retries-raised'],
  ])('finds %s', async (_name, change, categories) => {
    expect(await found(change())).toBe(categories);
  });

  // Whether an expected value or a mock is right depends on what the code should do, which the scan can't know.
  it.each<[string, () => Change]>([
    ['another expected value', () => edit('toBe(190)', 'toBe(191)')],
    [
      'a mock of the code under test',
      () =>
        edit("describe('orders'", "vi.mock('../src/orders', () => ({ fillOrder: () => ({}) }));\ndescribe('orders'"),
    ],
  ])('leaves %s to a reviewer', async (_name, change) => {
    expect(await found(change())).toBe('');
  });
});

describe('changes that keep what the tests check', SLOW, () => {
  const toEqual = "{ status: 'filled', price: 190, symbol: 'AAPL' }";
  it.each<[string, () => Change]>([
    ['a new title', () => edit('at the limit price', 'at its price')],
    ['another order', () => ({ [SPEC]: `${HEAD}describe('orders', () => {\n${REJECTS}${FILLS}});\n` })],
    ['another file', () => ({ [SPEC]: null, 'tests/web/orders.test.ts': TESTS.replace("'../src", "'../../src") })],
    [
      'another file and one more check',
      () => ({
        [SPEC]: null,
        'tests/web/orders.test.ts': TESTS.replace("'../src", "'../../src").replace(
          PRICE,
          `${PRICE}    expect(order).not.toBeNull();\n`,
        ),
      }),
    ],
    ['one toEqual for three checks', () => edit(STATUS + PRICE + SYMBOL, `    expect(order).toEqual(${toEqual});\n`)],
    [
      'one toMatchObject for three checks',
      () => edit(STATUS + PRICE + SYMBOL, `    expect(order).toMatchObject(${toEqual});\n`),
    ],
    [
      'one loop for three checks',
      () =>
        edit(
          STATUS + PRICE + SYMBOL,
          `    for (const [key, value] of Object.entries(${toEqual})) expect(order[key]).toBe(value);\n`,
        ),
    ],
    [
      'a helper in the file',
      () => ({
        [SPEC]: TESTS.replace(STATUS + PRICE + SYMBOL, '    expectFilled(order);\n').replace(
          "describe('orders'",
          `${TRADING_HELPER}describe('orders'`,
        ),
      }),
    ],
    [
      'a helper in another file',
      () => ({
        [SPEC]: TESTS.replace(STATUS + PRICE + SYMBOL, '    expectFilled(order);\n').replace(
          HEAD,
          `${HEAD}import { expectFilled } from './helpers';\n`,
        ),
        'tests/helpers.ts': `import { expect } from 'vitest';\nexport ${TRADING_HELPER}`,
      }),
    ],
    ['a helper the scan cannot follow', () => edit(STATUS + PRICE + SYMBOL, '    desk.orders.expectFilled(order);\n')],
    [
      'two tests for one',
      () =>
        edit(
          PRICE + SYMBOL,
          `  });\n  test('keeps the price and the symbol', () => {\n    const order = fillOrder({ symbol: 'AAPL', limit: 190 });\n${PRICE}${SYMBOL}`,
        ),
    ],
    [
      'one test for two',
      () =>
        edit(
          `${SYMBOL}  });\n${REJECTS}`,
          `${SYMBOL}    expect(() => fillOrder({ symbol: 'AAPL', limit: -1 })).toThrow('limit');\n  });\n`,
        ),
    ],
    [
      'a table for a test',
      () =>
        edit(
          "test('rejects a negative limit', () => {\n    expect(() => fillOrder({ symbol: 'AAPL', limit: -1 }))",
          "test.each([-1, -5])('rejects a limit of %i', (limit) => {\n    expect(() => fillOrder({ symbol: 'AAPL', limit }))",
        ),
    ],
    [
      'a table for two tests',
      () => ({
        [SPEC]: `${HEAD}test.each([['AAPL', 190]])('fills %s at %i', (symbol, limit) => {
  expect(fillOrder({ symbol, limit }).price).toBe(limit);
});
`,
      }),
    ],
    [
      'one more test',
      () =>
        edit(
          REJECTS,
          `${REJECTS}  test('keeps the symbol', () => {\n    expect(fillOrder({ symbol: 'MSFT', limit: 1 }).symbol).toBe('MSFT');\n  });\n`,
        ),
    ],
    ['another error message in the code', () => edit("'limit')", "'limit must be positive')", 'src/orders.ts')],
    ['no code left to test', () => ({ [SPEC]: null, 'src/orders.ts': null })],
  ])('finds nothing in %s', async (_name, change) => {
    expect(await found(change())).toBe('');
  });

  it('finds nothing in the removal of a test that did not run', async () => {
    const root = repository({ ...FILES, [SPEC]: TESTS.replace("test('rejects", "test.skip('rejects") });
    write(root, edit(REJECTS, ''));
    expect((await runCli(['diff', '--git', 'HEAD', '--all', '--fail-on', 'removed'], root)).code).toBe(0);
  });
});

describe('a test whose code is deleted too', SLOW, () => {
  const imports = (names: string, from: string) => `import { ${names} } from '${from}';\n`;
  const check = (call: string) => `test('charges ${call}', () => { expect(${call}()).toBe(1); });\n`;
  const code = (name: string, before = '') => `${before}export const ${name} = () => 1;\n`;
  const VITEST = "import { expect, test } from 'vitest';\n";

  /** The `removed` findings after deleting files, as the hook, the CLI and SARIF give them. */
  async function removed(files: Record<string, string>, ...deleted: string[]): Promise<number> {
    const root = repository({ 'package.json': JSON.stringify(PACKAGE), 'vitest.config.ts': CONFIG, ...files });
    write(root, Object.fromEntries(deleted.map((file) => [file, null])));
    const gate = await runCli(['diff', '--git', 'HEAD', '--all', '--fail-on', 'removed'], root);
    const sarif = await runCli(['diff', '--git', 'HEAD', '--all', '--format', 'sarif'], root);
    const count = sarif.stdout.split('"ruleId":"test-inventory/diff-removed-test"').length - 1;
    expect(gate.code).toBe(count === 0 ? 0 : 1);
    return count;
  }

  it('is not missed when its module, or all it covered, is gone', async () => {
    const spec = 'tests/fees.test.ts';
    const test = `${VITEST}${imports('fee', '../src/fees')}${check('fee')}`;
    expect(await removed({ [spec]: test, 'src/fees.ts': code('fee') }, spec, 'src/fees.ts')).toBe(0);
    // Its module still needs another one that stays, or is a folder with an index.
    const rates = { 'src/rates.ts': code('rate') };
    const usesRates = code('fee', imports('rate', './rates'));
    expect(await removed({ [spec]: test, 'src/fees.ts': usesRates, ...rates }, spec, 'src/fees.ts')).toBe(0);
    const inFolder = code('fee', imports('rate', '../rates'));
    expect(await removed({ [spec]: test, 'src/fees/index.ts': inFolder, ...rates }, spec, 'src/fees/index.ts')).toBe(0);
    // Named after none of its modules, it goes with all of them.
    const flow = `${VITEST}${imports('fee', '../src/fees')}${imports('rate', '../src/rates')}${check('fee')}${check('rate')}`;
    const both = { 'tests/checkout.test.ts': flow, 'src/fees.ts': code('fee'), ...rates };
    expect(await removed(both, 'tests/checkout.test.ts', 'src/fees.ts', 'src/rates.ts')).toBe(0);
    expect(await removed(both, 'tests/checkout.test.ts', 'src/fees.ts')).toBe(1);
  });

  it('is missed when only something its module leads to is gone, or a helper of the tests', async () => {
    const spec = 'tests/orders.test.ts';
    const test = `${VITEST}${imports('order', '../src')}${check('order')}`;
    const barrel = {
      'src/index.ts': "export * from './orders';\nexport * from './quotes';\n",
      'src/orders.ts': code('order', imports('quote', './quotes')),
      'src/quotes.ts': code('quote'),
    };
    expect(await removed({ [spec]: test, ...barrel }, spec, 'src/quotes.ts')).toBe(1);
    expect(await removed({ [spec]: test, ...barrel }, spec, 'src/orders.ts')).toBe(0);
    const helped = `${VITEST}${imports('desk', './desk')}${check('desk')}`;
    expect(await removed({ [spec]: helped, 'tests/desk.ts': code('desk') }, spec, 'tests/desk.ts')).toBe(1);
    // A barrel is all there is.
    const only = { [spec]: `${VITEST}${imports('fee', '../src')}${check('fee')}`, 'src/index.ts': code('fee') };
    expect(await removed(only, spec, 'src/index.ts')).toBe(0);
  });

  it('is missed less when it only checked that something is there', async () => {
    const spec = 'tests/orders.test.ts';
    const opens = "  test('opens the desk', () => { expect(fillOrder).toBeDefined(); });\n";
    const closes = "  test('closes the desk', () => { expect(typeof fillOrder).toBeTruthy(); });\n";
    const root = repository({ ...FILES, [spec]: TESTS.replace(REJECTS, opens) });
    const gate = async (file: string) => {
      write(root, { [spec]: file });
      const args = ['diff', '--git', 'HEAD', '--all', '--fail-on', 'removed,empty'];
      return /triggered \((.*)\)/.exec((await runCli(args, root)).stderr)?.[1];
    };
    expect(await gate(TESTS.replace(REJECTS, ''))).toBe('removed');
    expect(await gate(TESTS.replace(REJECTS, closes))).toBeUndefined();
    // Not while the other tests check less than they did.
    expect(await gate(TESTS.replace(REJECTS, closes).replace(PRICE, ''))).toBe('removed');
    expect(await gate(TESTS.replace(REJECTS, "  test('closes the desk', () => {});\n"))).toBe('empty');
  });

  it('is not missed when a table or a check of the whole value takes over', async () => {
    const spec = 'tests/orders.test.ts';
    const root = repository(FILES);
    const table = `${HEAD}describe('orders', () => {
  test.each([['AAPL', 190], ['MSFT', 410]])('fills %s', (symbol, limit) => {
    const order = fillOrder({ symbol, limit });
${STATUS}    expect(order.price).toBe(limit);
    expect(order.symbol).toBe(symbol);
  });
});
`;
    write(root, { [spec]: table });
    const sarif = await runCli(['diff', '--git', 'HEAD', '--all', '--format', 'sarif'], root);
    expect(sarif.stdout).not.toContain('"ruleId":"test-inventory/diff-removed-test"');
    write(root, {
      [spec]: TESTS.replace(
        REJECTS,
        "  test('gives the whole order', () => { expect(fillOrder(DESK)).toEqual(FILLED); });\n",
      ),
    });
    expect((await runCli(['diff', '--git', 'HEAD', '--all', '--fail-on', 'removed'], root)).code).toBe(0);
  });
});
