import { existsSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { mochaGlobRules, mochaSpec } from '../src/config-runs.ts';
import { scan } from '../src/index.ts';
import { project } from './project.ts';

const order = "it('settles the order', () => {});";
const playwrightOrder = "const {test} = require('@playwright/test'); test('settles the order', () => {});";

function manifest(pkg: string, version: string, command: string) {
  return JSON.stringify({ devDependencies: { [pkg]: version }, scripts: { test: command } });
}

function testSources(files: string[], source = order) {
  return Object.fromEntries(files.map((file) => [file, source]));
}

// Every fixture has one test per file. Check file discovery and the records consumers actually receive.
async function expectFiles(root: string, expected: string[]) {
  const inventory = await scan({ root });
  expect(inventory.files.map((file) => file.relativeFilePath).sort()).toEqual(expected);
  expect(inventory.tests.map((test) => test.relativeFilePath).sort()).toEqual(expected);
}

describe('Playwright project dependencies with a package-script file filter', () => {
  it.each([
    { second: '', topProjects: [] },
    { second: 'playwright test', topProjects: null },
    { second: 'playwright test orders checks', topProjects: null },
    { second: 'playwright test spec', topProjects: [] },
    { second: 'playwright test balances', topProjects: [] },
  ])(
    'combines location filters without a Playwright config, with a second script "$second"',
    async ({ second, topProjects }) => {
      const root = project({
        'package.json': JSON.stringify({
          devDependencies: { '@playwright/test': '1.65.1' },
          scripts: { orders: 'playwright test orders', ledger: second },
        }),
        'tests/orders.spec.js': `const {test}=require('@playwright/test'); const {check}=require('./checks.cjs');
        check('settles an order'); test.describe('settlement desk', () => check('records a ledger entry'));`,
        'tests/checks.cjs': "const {test}=require('@playwright/test'); exports.check = title => test(title, () => {});",
      });
      const { tests } = await scan({ root });
      expect(tests.map((test) => [test.title, test.projects])).toEqual([
        ['settles an order', topProjects],
        ['records a ledger entry', null],
      ]);
    },
  );

  it.each([
    { usage: "check('top');", expected: [] },
    { usage: "test.describe('orders desk', () => check('nested'));", expected: ['nested', 'seed'] },
    { usage: "check('top'); test.describe('orders desk', () => check('nested'));", expected: ['nested', 'seed'] },
    { usage: "check('top'); test('local', () => {});", expected: ['local', 'seed', 'top'] },
  ])('uses the suite and declaration locations for a filtered entry: $usage', async ({ usage, expected }) => {
    const root = project({
      'package.json': manifest('@playwright/test', '1.65.1', 'playwright test orders'),
      'playwright.config.cjs': `module.exports = {testDir:'tests', projects:[
        {name:'seed',testMatch:'**/*.seed.js'}, {name:'ui',testMatch:'**/*.ui.js',dependencies:['seed']}]};`,
      'tests/orders.ui.js': "const {test}=require('@playwright/test'); const {check}=require('./checks.cjs'); " + usage,
      'tests/checks.cjs':
        "const {test}=require('@playwright/test'); exports.check = title => test.describe('order ledger', () => test(title, () => {}));",
      'tests/session.seed.js': "const {test}=require('@playwright/test'); test('seed', () => {});",
    });
    const inventory = await scan({ root });
    expect(
      inventory.tests
        .filter((test) => test.projects?.length)
        .map((test) => test.title)
        .sort(),
    ).toEqual(expected);
  });

  it.each([
    { selected: 'module.exports = {};', seed: false },
    { selected: "import { test } from '@playwright/test';", seed: false },
    { selected: "const {test} = require('@playwright/test'); test.beforeEach(() => {});", seed: false },
    { selected: "require('./register.js').orders();", seed: true },
    { selected: "require('./side-effect.js');", seed: true },
    { selected: "const entry = './side-effect.cjs'; require(entry);", seed: true },
    { selected: "await import('./side-effect.cjs');", seed: true },
    { selected: 'export const order = {', seed: true },
    { selected: "require('./ledger-util.cjs');", seed: false },
    { selected: "import './reexport.mjs';", seed: true },
    { selected: "import './rates.mjs';", seed: false },
    { selected: "import './missing-rate.mjs';", seed: true },
    { selected: "import './invalid-rate.mjs';", seed: true },
    { selected: "require('ledger-registration-plugin');", seed: true },
    { selected: "const {test} = require('@playwright/test'); test('settles the order');", seed: true },
  ])('collects prerequisites according to what the selected spec registers: $selected', async ({ selected, seed }) => {
    const root = project({
      'package.json': manifest('@playwright/test', '1.65.1', 'playwright test orders'),
      'playwright.config.cjs': `module.exports = {testDir:'tests', projects:[
        {name:'seed',testMatch:'**/*.seed.js'}, {name:'ui',testMatch:'**/*.ui.js',dependencies:['seed']},
        {name:'ledger',testMatch:'**/*.spec.js'}]};`,
      'tests/orders.ui.js': selected,
      'tests/orders.spec.js': playwrightOrder,
      'tests/session.seed.js': playwrightOrder,
      'tests/register.js': `exports.orders = () => { ${playwrightOrder} };`,
      'tests/side-effect.js': playwrightOrder,
      'tests/side-effect.cjs': playwrightOrder,
      'tests/ledger-util.cjs': 'exports.fee = 2;',
      'tests/reexport.mjs': "export {} from './side-effect.js';",
      'tests/rates.mjs': "export {fee} from './ledger-util.cjs';",
      'tests/missing-rate.mjs': "export * from './absent.mjs';",
      'tests/invalid-rate.mjs': 'export const rate = {',
    });
    const inventory = await scan({ root });
    const paths = inventory.tests.map((test) => test.relativeFilePath);
    expect(paths).toContain('tests/orders.spec.js');
    expect(paths.includes('tests/session.seed.js')).toBe(seed);
  });

  it.each([
    ['grep: /settles/', true],
    ['grep: /cancelled/', false],
    ['grepInvert: /cancelled/', true],
    ['grepInvert: /settles/', false],
    ['grep: /ui orders.ui.js settlement desk settles the order @smoke/', true],
  ] as const)('uses project title selection before including prerequisites with %s', async (filter, seeded) => {
    const root = project({
      'package.json': manifest('@playwright/test', '1.65.1', 'playwright test orders'),
      'playwright.config.cjs': `module.exports = { testDir: 'tests', projects: [
        { name: 'seed', testMatch: '**/*.seed.js' },
        { name: 'ui', testMatch: '**/*.ui.js', dependencies: ['seed'], ${filter} }
      ]};`,
      'tests/orders.ui.js': `const {test} = require('@playwright/test');
        test.describe('settlement desk', {tag: '@smoke'}, () => {test('settles the order', () => {});});`,
      'tests/session.seed.js': playwrightOrder,
    });
    const { tests } = await scan({ root });
    const ui = tests.find((test) => test.relativeFilePath === 'tests/orders.ui.js');
    expect(ui?.projects).toEqual(seeded ? ['ui'] : []);
    expect(tests.some((test) => test.relativeFilePath === 'tests/session.seed.js')).toBe(seeded);
  });

  it.each([
    {
      connected: true,
      expected: ['tests/orders.spec.js', 'tests/session.clean.js', 'tests/session.prepare.js', 'tests/session.seed.js'],
    },
    { connected: false, expected: ['tests/orders.spec.js'] },
  ])(
    'collects the selected spec and its reachable projects when connected=$connected',
    async ({ connected, expected }) => {
      const config = {
        testDir: 'tests',
        projects: [
          { name: 'prepare', testMatch: '**/*.prepare.js' },
          { name: 'clean', testMatch: '**/*.clean.js' },
          { name: 'seed', testMatch: '**/*.seed.js', dependencies: ['prepare'], teardown: 'clean' },
          { name: 'ui', testMatch: '**/*.spec.js', dependencies: connected ? ['seed'] : [] },
        ],
      };
      const root = project({
        'package.json': manifest('@playwright/test', '1.65.1', 'playwright test orders.spec'),
        'playwright.config.cjs': 'module.exports = ' + JSON.stringify(config),
        ...testSources(
          [
            'tests/orders.spec.js',
            'tests/fees.spec.js',
            'tests/session.prepare.js',
            'tests/session.seed.js',
            'tests/session.clean.js',
          ],
          playwrightOrder,
        ),
      });
      await expectFiles(root, expected);
    },
  );
});

describe('Playwright module initialization across spec files', () => {
  it.each([
    { reverseProjects: false, commands: ['playwright test'], owners: ['orders-a'] },
    { reverseProjects: true, commands: ['playwright test orders'], owners: ['orders-z'] },
    {
      reverseProjects: false,
      commands: ['playwright test orders-a', 'playwright test orders-z'],
      owners: ['orders-a', 'orders-z'],
    },
    {
      reverseProjects: false,
      commands: ['playwright test orders', 'playwright test orders-z'],
      owners: ['orders-a', 'orders-z'],
    },
    { reverseProjects: true, commands: ['playwright test orders', 'playwright test orders-z'], owners: ['orders-z'] },
  ])(
    'keeps one initialization per process for $commands with reversed projects=$reverseProjects',
    async ({ reverseProjects, commands, owners }) => {
      const projects = ['orders-a', 'orders-z'].map((name) => ({ name, testMatch: '**/' + name + '.spec.cjs' }));
      if (reverseProjects) projects.reverse();
      const root = project({
        'package.json': JSON.stringify({
          devDependencies: { '@playwright/test': '1.65.1' },
          scripts: Object.fromEntries(commands.map((command, i) => ['ledger' + String(i), command])),
        }),
        'playwright.config.cjs': 'module.exports=' + JSON.stringify({ testDir: 'tests', projects }),
        'tests/orders-a.spec.cjs': "require('./ledger.cjs').settle();",
        'tests/orders-z.spec.cjs': "require('./ledger.cjs').settle();",
        'tests/ledger.cjs': `const {test}=require('@playwright/test');
        test('registers the exchange rate', () => {}); exports.settle = () => test('settles a trade', () => {});`,
      });
      const { tests } = await scan({ root });
      const specsFor = (title: string) =>
        tests.filter((test) => test.title === title).map((test) => test.relativeFilePath);
      expect(specsFor('settles a trade')).toEqual(['tests/orders-a.spec.cjs', 'tests/orders-z.spec.cjs']);
      expect(specsFor('registers the exchange rate')).toEqual(owners.map((name) => 'tests/' + name + '.spec.cjs'));
    },
  );
  it.each([
    { registration: "(() => require('./fees.cjs'))();", owner: 'a' },
    { registration: "for(;;){require('./fees.cjs');break;}", owner: 'a' },
    { registration: "(function registerFees(){require('./fees.cjs');})();", owner: 'a' },
    { registration: "(function*(){require('./fees.cjs');})();", owner: 'b' },
    { registration: "if (false) require('./fees.cjs');", owner: 'b' },
    { registration: "if (true) {} else require('./fees.cjs');", owner: 'b' },
    { registration: "true ? 0 : require('./fees.cjs');", owner: 'b' },
    { registration: "false && require('./fees.cjs');", owner: 'b' },
    { registration: "true || require('./fees.cjs');", owner: 'b' },
    { registration: "'settled' ?? require('./fees.cjs');", owner: 'b' },
    { registration: "null ?? require('./fees.cjs');", owner: 'a' },
    { registration: "switch (null){case null: require('./fees.cjs');}", owner: 'a' },
    { registration: "switch (process.env.LEDGER){case 'open': require('./fees.cjs');}", owner: 'a' },
    { registration: "switch ('open'){case process.env.LEDGER: require('./fees.cjs');}", owner: 'a' },
    { registration: "switch ({}){default: require('./fees.cjs');}", owner: 'a' },
    { registration: "switch ('open'){case 'closed': require('./fees.cjs');break;}", owner: 'b' },
    { registration: "switch ('open'){case 'open': break; default: require('./fees.cjs');}", owner: 'b' },
    { registration: "switch ('open'){case 'open':; case 'closed': require('./fees.cjs');}", owner: 'a' },
    { registration: "switch ('open'){default: require('./fees.cjs');break; case 'closed': break;}", owner: 'a' },
  ])('collects the shared module first in $owner for $registration', async ({ registration, owner }) => {
    const root = project({
      'package.json': manifest('@playwright/test', '1.65.1', 'playwright test'),
      'playwright.config.cjs': "module.exports={testDir:'tests'};",
      'tests/a.spec.cjs': registration + playwrightOrder,
      'tests/b.spec.cjs': "require('./fees.cjs');" + playwrightOrder,
      'tests/fees.cjs': "require('@playwright/test').test('calculates the settlement fee',()=>{});",
    });
    const { tests } = await scan({ root });
    expect(
      tests.filter((test) => test.title === 'calculates the settlement fee').map((test) => test.relativeFilePath),
    ).toEqual(['tests/' + owner + '.spec.cjs']);
  });

  it('initializes a module in the suite passed as an argument before an immediate function body loads it', async () => {
    const root = project({
      'package.json': manifest('@playwright/test', '1.65.1', 'playwright test'),
      'playwright.config.cjs': "module.exports={testDir:'tests'};",
      'tests/orders.spec.cjs': `const {test}=require('@playwright/test');
        (()=>require('./fees.cjs'))(test.describe('closing auction',()=>require('./fees.cjs')));`,
      'tests/fees.cjs': "require('@playwright/test').test('quotes a settlement fee',()=>{});",
    });
    const { tests } = await scan({ root });
    expect(tests.map((test) => [test.suitePath, test.title])).toEqual([
      [['closing auction'], 'quotes a settlement fee'],
    ]);
  });

  it('keeps the guard on a direct declaration beside an unreachable module load', async () => {
    const root = project({
      'package.json': manifest('@playwright/test', '1.65.1', 'playwright test'),
      'playwright.config.cjs': "module.exports={testDir:'tests'};",
      'tests/orders.spec.cjs':
        "const {test}=require('@playwright/test'); if(false){require('./fees.cjs');test('quotes a fee',()=>{});}",
      'tests/fees.cjs': "require('@playwright/test').test('charges a fee',()=>{});",
    });
    const { tests } = await scan({ root });
    expect(tests.map((test) => [test.title, test.isInCondition])).toEqual([['quotes a fee', true]]);
  });

  it.each([
    "while(false){require('./fees.cjs');}",
    "for(let i=0;false;require('./fees.cjs')){}",
    "for(let i=0;i<1;require('./fees.cjs')){break;}",
    "do{break;}while(require('./fees.cjs'));",
    "for(const venue in {})require('./fees.cjs');",
    "[].map(()=>{require('./fees.cjs');return 'settled';});",
    "switch('open'){case 'open':break;require('./fees.cjs');}",
    "closing:{break closing;require('./fees.cjs');}",
    "for(const venue of ['open']){continue;require('./fees.cjs');}",
    "for(const venue of []){require('./fees.cjs');}",
    "[].forEach(()=>require('./fees.cjs'));",
    "for(const venue of ['open']){break;require('./fees.cjs');}",
  ])('leaves a shared registration to the next spec after %s', async (registration) => {
    const root = project({
      'package.json': manifest('@playwright/test', '1.65.1', 'playwright test'),
      'playwright.config.cjs': "module.exports={testDir:'tests'};",
      'tests/a.spec.cjs': registration + playwrightOrder,
      'tests/b.spec.cjs': "require('./fees.cjs');" + playwrightOrder,
      'tests/fees.cjs': "require('@playwright/test').test('charges a settlement fee',()=>{});",
    });
    const { tests } = await scan({ root });
    expect(
      tests.filter((test) => test.title === 'charges a settlement fee').map((test) => test.relativeFilePath),
    ).toEqual(['tests/b.spec.cjs']);
  });

  it('retains the guard on direct declarations following an early return during discovery', async () => {
    const root = project({
      'package.json': manifest('@playwright/test', '1.65.1', 'playwright test'),
      'playwright.config.cjs': "module.exports={testDir:'tests'};",
      'tests/orders.spec.cjs': `const {test}=require('@playwright/test');
        function registerFees(active){if(!active) return; require('./fees.cjs'); test('quotes a fee',()=>{});}registerFees(false);`,
      'tests/fees.cjs': "require('@playwright/test').test('charges a fee',()=>{});",
    });
    const { tests } = await scan({ root });
    expect(tests.map((test) => [test.title, test.isInCondition])).toEqual([['quotes a fee', true]]);
  });

  it('initializes only modules still new to either overlapping command', async () => {
    const root = project({
      'package.json': JSON.stringify({
        devDependencies: { '@playwright/test': '1.65.1' },
        scripts: {
          orders: 'playwright test orders',
          market: 'playwright test market',
        },
      }),
      'playwright.config.cjs': "module.exports={testDir:'tests'};",
      'tests/a-orders.spec.cjs': "require('./prices.cjs');require('./fees.cjs');",
      'tests/b-market.spec.cjs': "require('./fees.cjs');",
      'tests/z-orders-market.spec.cjs': "require('./prices.cjs');require('./fees.cjs');",
      'tests/prices.cjs': "require('@playwright/test').test('quotes a price',()=>{});",
      'tests/fees.cjs': "require('@playwright/test').test('charges a fee',()=>{});",
    });
    const { tests } = await scan({ root });
    expect(
      tests.filter((test) => test.relativeFilePath.endsWith('z-orders-market.spec.cjs')).map((test) => test.title),
    ).toEqual(['quotes a price']);
  });

  it.each([false, true])('starts the setup project when the later spec registers a local test=%s', async (local) => {
    const root = project({
      'package.json': manifest('@playwright/test', '1.65.1', 'playwright test orders'),
      'playwright.config.cjs':
        'module.exports=' +
        JSON.stringify({
          testDir: 'tests',
          projects: [
            { name: 'early', testMatch: '**/orders-alpha.spec.cjs' },
            { name: 'late', testMatch: '**/orders-zulu.spec.cjs', dependencies: ['seed'] },
            { name: 'seed', testMatch: '**/*.seed.cjs' },
          ],
        }),
      'tests/orders-alpha.spec.cjs': "require('./register.cjs');",
      'tests/orders-zulu.spec.cjs': "require('./register.cjs');" + (local ? playwrightOrder : ''),
      'tests/register.cjs': playwrightOrder,
      'tests/ledger.seed.cjs': playwrightOrder,
    });
    const { tests } = await scan({ root });
    expect(tests.map((test) => test.relativeFilePath)).toEqual(
      local
        ? ['tests/ledger.seed.cjs', 'tests/orders-alpha.spec.cjs', 'tests/orders-zulu.spec.cjs']
        : ['tests/orders-alpha.spec.cjs'],
    );
  });
});

describe('working directory of a package-script file filter', () => {
  const runners: { pkg: string; version: string; command: string; config: Record<string, string>; source: string }[] = [
    {
      pkg: 'jest',
      version: '30.5.2',
      command: 'jest --runTestsByPath',
      config: { 'jest.config.cjs': "module.exports = {testMatch:['**/*.spec.js']};" },
      source: order,
    },
    {
      pkg: 'vitest',
      version: '5.1.0',
      command: 'vitest run',
      config: { 'vitest.config.mjs': "export default {test:{include:['**/*.spec.js']}};" },
      source: "import {it} from 'vitest'; " + order,
    },
    {
      pkg: '@playwright/test',
      version: '1.65.1',
      command: 'playwright test',
      config: { 'playwright.config.cjs': "module.exports = {testDir:'.'};" },
      source: playwrightOrder,
    },
    { pkg: 'mocha', version: '12.0.3', command: 'mocha', config: {}, source: order },
  ];

  describe.each(runners)('$pkg', ({ pkg, version, command, config, source }) => {
    it.each([
      ['the package root', command + ' desk/tests/orders.spec.js'],
      ['a subdirectory', 'cd desk && ' + command + ' tests/orders.spec.js'],
    ])('selects the desk spec when the command runs from %s', async (_, script) => {
      const root = project({
        ...config,
        'package.json': manifest(pkg, version, script),
        ...testSources(
          ['desk/tests/orders.spec.js', 'desk/tests/quotes.spec.js', 'tests/orders.spec.js', 'tests/fees.spec.js'],
          source,
        ),
      });
      await expectFiles(root, ['desk/tests/orders.spec.js']);
    });
  });
});

describe('Mocha spec lookup and options', () => {
  const fees = 'test/fees.js';
  const orders = 'test/orders.js';
  const quotes = 'test/quotes.js';

  function mochaProject(command: string, files: string[], settings: Record<string, unknown> = {}) {
    return project({
      'package.json': manifest('mocha', '12.0.3', command),
      '.mocharc.json': JSON.stringify(settings),
      ...testSources(files),
    });
  }

  it.each([
    { spec: './test/orders.js', ignore: './test/orders.js', expected: [fees] },
    { spec: './test/orders.js', ignore: orders, expected: [fees, orders] },
    { spec: './test/orders.js test/orders.js', ignore: orders, expected: [fees, orders] },
    { spec: orders, ignore: orders, expected: [fees] },
  ])('applies --ignore $ignore to the spec as written ($spec)', async ({ spec, ignore, expected }) => {
    const root = mochaProject(`mocha ${fees} ${spec} --ignore ${ignore}`, [fees, orders]);
    await expectFiles(root, expected);
  });

  it('matches an absolute ignore against the absolute spec', async () => {
    const root = project(testSources([fees, orders]));
    const absolute = path.join(root, orders).split(path.sep).join('/');
    writeFileSync(
      path.join(root, 'package.json'),
      manifest('mocha', '12.0.3', `mocha ${fees} "${absolute}" --ignore "${absolute}"`),
    );
    await expectFiles(root, [fees]);
  });

  it('applies both ignore and exclude entries from the same config', async () => {
    const root = mochaProject('mocha', [fees, orders, quotes], { spec: 'test/*.js', ignore: orders, exclude: quotes });
    await expectFiles(root, [fees]);
  });

  it.each([
    { form: 'comma-separated', extension: 'js,cjs' },
    { form: 'array', extension: ['js', 'cjs'] },
  ])('loads both configured extensions in $form form', async ({ extension }) => {
    const root = mochaProject('mocha test', [orders, 'test/quotes.cjs', 'test/fees.mjs'], { extension });
    await expectFiles(root, [orders, 'test/quotes.cjs']);
  });

  it.each([
    { form: 'comma-separated', file: 'preload/orders.js,preload/quotes.js' },
    { form: 'array', file: ['preload/orders.js', 'preload/quotes.js'] },
  ])('loads both configured preloads outside the test directory in $form form', async ({ file }) => {
    const root = mochaProject(
      `mocha ${fees}`,
      [fees, 'preload/orders.js', 'preload/quotes.js', 'preload/balances.js'],
      { file },
    );
    await expectFiles(root, ['preload/orders.js', 'preload/quotes.js', fees]);
  });

  it.each([
    ['preload/orders', 'preload/orders.js'],
    ['preload/hooks', 'preload/hooks/index.js'],
    ['preload/hooks/index.js', 'preload/hooks/index.js'],
  ])('resolves --file %s to %s', async (argument, source) => {
    const root = mochaProject(`mocha ${fees} --file ${argument}`, [
      fees,
      'preload/orders.js',
      'preload/hooks/index.js',
      'preload/hooks/fees.js',
    ]);
    await expectFiles(root, [source, fees]);
  });

  it('discovers an extensionless preload when the project root is reached through a directory link', async () => {
    const root = mochaProject(`mocha ${fees} --file preload/orders`, [fees, 'preload/orders.js']);
    const linked = path.join(project({}), 'desk');
    symlinkSync(root, linked, 'junction');
    await expectFiles(linked, ['preload/orders.js', fees]);
  });

  it('matches repeated configured extensions on an extensionless spec', async () => {
    const root = mochaProject('mocha test/orders', [
      'test/orders.cjs',
      orders,
      'test/orders.js.cjs',
      'test/orders-other.js',
    ]);
    await expectFiles(root, ['test/orders.cjs', orders, 'test/orders.js.cjs']);
  });
});

describe('shell directory changes before a Jest file argument', () => {
  it.each([
    ['cd desk;', 'desk/tests/orders.spec.js'],
    ['cd -- desk &&', 'desk/tests/orders.spec.js'],
    ['cd -L desk &&', 'desk/tests/orders.spec.js'],
    ['echo ready | cd desk &&', 'tests/orders.spec.js'],
    ['cd missing;', 'tests/orders.spec.js'],
    ['false && cd desk;', 'tests/orders.spec.js'],
    ['true || cd desk;', 'tests/orders.spec.js'],
    ['cd desk && true || cd ..;', 'desk/tests/orders.spec.js'],
    [': || cd desk;', 'tests/orders.spec.js'],
  ])('resolves a file from the shell directory after %s', async (prefix, selected) => {
    const root = project({
      'package.json': manifest('jest', '30.5.2', prefix + ' jest --runTestsByPath tests/orders.spec.js'),
      'jest.config.cjs': "module.exports = {testMatch:['**/*.spec.js']};",
      ...testSources(['tests/orders.spec.js', 'desk/tests/orders.spec.js', 'desk/tests/quotes.spec.js']),
    });
    await expectFiles(root, [selected]);
  });
});

describe('Mocha glob expansion before file collection', () => {
  it.each([
    ['test/[!a].js', ['test/[a].js', 'test/a.js', 'test/account.js']],
    ['test/[a].js', ['test/[a].js', 'test/account.js', 'test/b.js']],
    ['test/!(a).js', ['test/a.js']],
    ['!test/a.js', ['test/a.js']],
    ['!!test/a.js', ['test/[a].js', 'test/account.js', 'test/b.js']],
    ['#test/*.js', ['test/[a].js', 'test/a.js', 'test/account.js', 'test/b.js']],
  ] as const)('matches the Mocha ignore expression %s', async (ignore, expected) => {
    const root = project({
      'package.json': manifest('mocha', '12.0.3', "mocha 'test/*.js'"),
      '.mocharc.json': JSON.stringify({ ignore }),
      ...testSources(['test/[a].js', 'test/a.js', 'test/b.js', 'test/account.js']),
    });
    await expectFiles(root, [...expected]);
  });

  it.each([
    { spec: 'test/{orders,quotes}.js', expected: ['test/fees.js', 'test/orders.js.cjs'] },
    {
      spec: 'test/{orders,quotes}',
      expected: ['test/fees.js', 'test/orders.js', 'test/orders.js.cjs', 'test/quotes.js'],
    },
  ])('tries the configured extensions on the brace expression $spec', async ({ spec, expected }) => {
    const root = project({
      'package.json': manifest('mocha', '12.0.3', `mocha test/fees.js '${spec}'`),
      ...testSources(['test/fees.js', 'test/orders.js', 'test/orders.js.cjs', 'test/quotes.js']),
    });
    await expectFiles(root, expected);
  });
  it('matches a dotted ignore glob against only the specs with the same prefix', async () => {
    const root = project({
      'package.json': manifest('mocha', '12.0.3', "mocha ./test/orders.js test/quotes.js --ignore './test/*.js'"),
      ...testSources(['test/orders.js', 'test/quotes.js']),
    });
    await expectFiles(root, ['test/quotes.js']);
  });

  // Mocha 12.0.3 on macOS ignores none of the files with `test/*.LEGACY.js` and keeps `test/Orders.spec.js` with
  // `test/[a-z]*.js`, `test/[[:lower:]]*.js` and `test/{a..p}*.js`: its ignore tells upper from lower case on every
  // system, even where the file system doesn't.
  it.each([
    [
      'test/*.LEGACY.js',
      ['test/24h-volume.spec.js', 'test/Orders.spec.js', 'test/fills.legacy.js', 'test/quotes.spec.js'],
    ],
    ['test/[a-z]*.js', ['test/24h-volume.spec.js', 'test/Orders.spec.js']],
    ['test/[0-9A-Z]*.js', ['test/fills.legacy.js', 'test/quotes.spec.js']],
    ['test/[0-B]*.js', ['test/Orders.spec.js', 'test/fills.legacy.js', 'test/quotes.spec.js']],
    ['test/[[:digit:]]*.js', ['test/Orders.spec.js', 'test/fills.legacy.js', 'test/quotes.spec.js']],
    ['test/{p..r}*.js', ['test/24h-volume.spec.js', 'test/Orders.spec.js', 'test/fills.legacy.js']],
    ['test/[[:alpha:]]*.js', ['test/24h-volume.spec.js']],
    ['test/[[:lower:]]*.js', ['test/24h-volume.spec.js', 'test/Orders.spec.js']],
    ['test/[[:upper:]]*.js', ['test/24h-volume.spec.js', 'test/fills.legacy.js', 'test/quotes.spec.js']],
    ['test/{a..p}*.js', ['test/24h-volume.spec.js', 'test/Orders.spec.js', 'test/quotes.spec.js']],
    ['test/[0-o]*.js', ['test/quotes.spec.js']],
    ['test/[P-z]*.js', ['test/24h-volume.spec.js', 'test/Orders.spec.js']],
  ] as const)(
    'matches the Mocha ignore expression %s in the case of each letter on every system',
    async (ignore, expected) => {
      const root = project({
        'package.json': manifest('mocha', '12.0.3', "mocha 'test/*.js'"),
        '.mocharc.json': JSON.stringify({ ignore }),
        ...testSources([
          'test/24h-volume.spec.js',
          'test/Orders.spec.js',
          'test/fills.legacy.js',
          'test/quotes.spec.js',
        ]),
      });
      await expectFiles(root, [...expected]);
    },
  );

  // Mocha 10.8.2 runs only `test/fills.spec.js` on every system, as Mocha 11 and later do on Linux; on macOS and
  // Windows, their glob library ignores case and runs `test/Orders.spec.js` too.
  it.each(['test/[a-z]*.js', 'test/{f,o}*.js', 'test/*RDERS.spec.js'])(
    'matches the Mocha spec glob %s in the case of each letter on Linux, and in any case on macOS and Windows',
    async (spec) => {
      const files = ['test/Orders.spec.js', 'test/fills.spec.js'];
      const ignoresCase = process.platform === 'darwin' || process.platform === 'win32';
      for (const version of ['10.8.2', '12.0.3']) {
        const root = project({
          'package.json': manifest('mocha', version, `mocha 'test/fills.spec.js' '${spec}'`),
          ...testSources(files),
        });
        await expectFiles(root, ignoresCase && version !== '10.8.2' ? files : ['test/fills.spec.js']);
      }
    },
  );
});

describe('the case of the letters in a Mocha spec', () => {
  const [ORDERS, FILLS, QUOTES] = ['test/Orders.spec.js', 'test/fills.spec.js', 'test/Quotes-L2/stream.spec.js'];
  const select = (spec: string, mocha: [number, number], platform: NodeJS.Platform) => {
    const root = project(testSources([ORDERS, FILLS, QUOTES]));
    const matches = mochaSpec(root, spec, ['js', 'cjs', 'mjs'], false, () => true, mochaGlobRules(mocha, platform));
    return [ORDERS, FILLS, QUOTES].filter((file) => matches(path.join(root, file)));
  };

  // What Mocha 10.8.2 and 12.0.3 ran on macOS. On Linux, every part of a spec tells upper from lower case.
  it.each([
    { spec: 'test/[a-z]*.js', mocha10: [FILLS], mocha12: [ORDERS, FILLS], linux: [FILLS] },
    { spec: 'test/*RDERS.spec.js', mocha10: [], mocha12: [ORDERS], linux: [] },
    { spec: 'test/ORDERS.spec', mocha10: [], mocha12: [ORDERS], linux: [] },
    { spec: 'TEST/*.spec.js', mocha10: [ORDERS, FILLS], mocha12: [ORDERS, FILLS], linux: [] },
    { spec: 'TEST/[a-z]*.js', mocha10: [FILLS], mocha12: [ORDERS, FILLS], linux: [] },
    { spec: 'test/quotes-l2/*.spec.js', mocha10: [QUOTES], mocha12: [QUOTES], linux: [] },
  ])(
    'matches $spec in any case on macOS and Windows, its wildcards only from Mocha 11',
    ({ spec, mocha10, mocha12, linux }) => {
      for (const platform of ['darwin', 'win32'] as const) {
        expect(select(spec, [10, 8], platform), platform).toEqual(mocha10);
        expect(select(spec, [12, 0], platform), platform).toEqual(mocha12);
      }
      expect(select(spec, [10, 8], 'linux')).toEqual(linux);
      expect(select(spec, [12, 0], 'linux')).toEqual(linux);
    },
  );

  it('finds a file or folder a spec names in another case where the file system ignores case', () => {
    const ignoresCase = existsSync(path.join(project({ 'test/fills.spec.js': order }), 'TEST'));
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const found = ignoresCase && platform !== 'linux';
      for (const mocha of [
        [10, 8],
        [12, 0],
      ] as const) {
        expect(select('test/ORDERS.spec.js', [...mocha], platform)).toEqual(found ? [ORDERS] : []);
        expect(select('test/quotes-l2', [...mocha], platform)).toEqual(found ? [QUOTES] : []);
        expect(select('test/fills.spec.js', [...mocha], platform)).toEqual([FILLS]);
        expect(select('test/Quotes-L2', [...mocha], platform)).toEqual([QUOTES]);
      }
    }
  });

  it.each([
    { spec: 'test/{fills,Quotes-L2/stream}.spec.js', mocha10: [FILLS, QUOTES] },
    { spec: 'test/[f]ills.spec.js', mocha10: [FILLS] },
  ])('reads braces and a one-letter class in $spec as wildcards only before Mocha 11', ({ spec, mocha10 }) => {
    expect(select(spec, [10, 8], 'linux')).toEqual(mocha10);
    expect(select(spec, [12, 0], 'linux')).toEqual([]);
  });
});

it('reports an unknown script working directory when a package leaves the scanned project', async () => {
  const root = project({
    'package.json': manifest('vitest', '5.1.0', 'cd .. && vitest run'),
    'tests/orders.spec.js': "import {it} from 'vitest'; " + order,
  });
  const result = await scan({ root });
  expect(result.diagnostics.map((d) => d.code)).toContain('config-value-unknown');
});

describe('Mocha character classes and extension values', () => {
  it.each([
    { spec: 'test/[a].js', expected: ['test/a.js.cjs', 'test/fees.js'] },
    { spec: 'test/[!a].js', expected: ['test/b.js', 'test/fees.js'] },
    { spec: 'test/!(a).js', expected: ['test/ab.js', 'test/b.js', 'test/fees.js'] },
    // Windows resolves the parent component before Mocha tests the literal path for existence.
    {
      spec: 'test/{a,b}/../a.js',
      expected: [process.platform === 'win32' ? 'test/a.js' : 'test/a.js.cjs', 'test/fees.js'],
    },
  ])('collects the files selected by $spec', async ({ spec, expected }) => {
    const root = project({
      'package.json': manifest('mocha', '12.0.3', `mocha test/fees.js '${spec}'`),
      ...testSources(['test/a.js', 'test/a.js.cjs', 'test/b.js', 'test/ab.js', 'test/fees.js']),
    });
    await expectFiles(root, expected);
  });
  it('preserves whitespace at the end of the last configured extension', async () => {
    const root = project({
      'package.json': manifest('mocha', '12.0.3', 'mocha test/fees.js test/orders'),
      '.mocharc.json': JSON.stringify({ extension: 'js,cjs ' }),
      ...testSources(['test/fees.js', 'test/orders.js', 'test/orders.cjs']),
    });
    await expectFiles(root, ['test/fees.js', 'test/orders.js']);
  });
});
