import { symlinkSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { Configs, settingAt, type Setting } from '../src/config.ts';
import { scan, scanSource, type Framework } from '../src/index.ts';
import { moduleResolver } from '../src/resolve.ts';
import { Values } from '../src/values.ts';
import { PLAYWRIGHT_PACKAGE, project, VITEST_PACKAGE } from './project.ts';

const SPEC = "import { test } from '@playwright/test';\ntest('places a market order', async () => {});\n";
const UNIT = "import { test } from 'vitest';\ntest('charges the minimum fee', () => {});\n";

describe('configs', () => {
  it('lists the config each scanned file uses: the nearest one in its folder or above, up to the root', async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.config.ts': "export default defineConfig({ test: { projects: ['packages/*'] } });\n",
      'packages/orders/vitest.config.ts': "export default defineProject({ test: { name: 'orders' } });\n",
      'packages/orders/src/fees.test.ts': UNIT,
      'packages/orders/src/routing.test.ts': UNIT,
      'packages/quotes/src/feed.test.ts': UNIT,
      'packages/risk/vitest.config.ts': "export default defineProject({ test: { name: 'risk' } });\n",
    });
    const inventory = await scan({ root, patterns: ['packages/*/src/*.test.ts'], framework: 'vitest' });
    expect(inventory.configs).toEqual([
      {
        relativeFilePath: 'packages/orders/vitest.config.ts',
        extends: [],
        projects: [{ name: 'orders', testDir: 'packages/orders', dependencies: [], recording: null }],
      },
      {
        relativeFilePath: 'vitest.config.ts',
        extends: [],
        projects: [
          { name: 'orders', testDir: 'packages/orders', dependencies: [], recording: null },
          { name: 'quotes', testDir: 'packages/quotes', dependencies: [], recording: null },
          { name: 'risk', testDir: 'packages/risk', dependencies: [], recording: null },
        ],
      },
    ]);
  });

  it.each([
    ['vitest', ['vite.config.ts', 'vitest.config.js', 'vitest.config.mts'], 'vitest.config.mts', 'tests/fees.test.ts'],
    ['playwright', ['playwright.config.mjs', 'playwright.config.js'], 'playwright.config.js', 'tests/orders.spec.ts'],
  ] as const)('picks the %s config the runner picks in a folder', async (framework, names, picked, test) => {
    const configs = Object.fromEntries(names.map((name) => [name, 'export default {};\n']));
    const manifest = framework === 'vitest' ? VITEST_PACKAGE : PLAYWRIGHT_PACKAGE;
    const root = project({ 'package.json': manifest, ...configs, [test]: framework === 'vitest' ? UNIT : SPEC });
    const inventory = await scan({ root, patterns: [test], framework });
    expect(inventory.configs).toEqual([
      {
        relativeFilePath: picked,
        extends: [],
        projects: [{ name: '', testDir: '.', dependencies: [], recording: null }],
      },
    ]);
  });

  it("lists no config for files without one, and leaves out the other framework's config", async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'vitest.config.ts': 'export default {};\n',
      'tests/orders.spec.ts': SPEC,
    });
    expect((await scan({ root, patterns: ['tests/*.spec.ts'], framework: 'playwright' })).configs).toEqual([]);
    const inventory = scanSource({ code: SPEC, relativeFilePath: 'tests/orders.spec.ts', framework: 'playwright' });
    expect(inventory.configs).toEqual([]);
  });

  it('lists the files a Vitest config builds on, through a workspace package and its re-exports', async () => {
    const root = project({
      'package.json': JSON.stringify({ workspaces: ['packages/*'], devDependencies: { vitest: '5.0.3' } }),
      'packages/vitest-config/package.json': JSON.stringify({ name: '@trading/vitest-config', exports: './index.ts' }),
      'packages/vitest-config/index.ts': "export * from './broker.ts';\n",
      'packages/vitest-config/broker.ts':
        "export const brokerDefaults = defineConfig({ test: { globals: true, environment: 'node' } });\n",
      'packages/orders/vitest.config.ts': [
        "import { defineProject, mergeConfig } from 'vitest/config';",
        "import { brokerDefaults } from '@trading/vitest-config';",
        '',
        "export default mergeConfig(brokerDefaults, defineProject({ test: { name: 'orders' } }));",
        '',
      ].join('\n'),
      'packages/orders/src/fees.test.ts': "describe('fees', () => {\n  it('charges the minimum', () => {});\n});\n",
    });
    const inventory = await scan({ root, patterns: ['packages/orders/src/*.test.ts'], framework: 'vitest' });
    expect(inventory.configs).toEqual([
      {
        relativeFilePath: 'packages/orders/vitest.config.ts',
        extends: ['packages/vitest-config/index.ts', 'packages/vitest-config/broker.ts'],
        projects: [{ name: 'orders', testDir: 'packages/orders', dependencies: [], recording: null }],
      },
    ]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it('lists a Playwright base config passed to defineConfig with the settings that override it', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'playwright.base.ts':
        "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ retries: 2 });\n",
      'playwright.config.ts': [
        "import { defineConfig } from '@playwright/test';",
        "import base from './playwright.base';",
        '',
        "export default defineConfig(base, { testDir: './tests', projects: [{ name: 'chromium' }] });",
        '',
      ].join('\n'),
      'tests/orders.spec.ts': SPEC,
    });
    const inventory = await scan({ root, patterns: ['tests/*.spec.ts'], framework: 'playwright' });
    expect(inventory.configs).toEqual([
      {
        relativeFilePath: 'playwright.config.ts',
        extends: ['playwright.base.ts'],
        projects: [{ name: 'chromium', testDir: 'tests', dependencies: [], recording: null }],
      },
    ]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it("merges a Playwright base config's projects by name, and its expect and use key by key, as defineConfig does", async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'base.config.ts': [
        "import { defineConfig, devices } from '@playwright/test';",
        '',
        'export default defineConfig({',
        "  testDir: './e2e',",
        "  expect: { timeout: 5_000, toHaveScreenshot: { pathTemplate: '{testDir}/__screenshots__/{arg}{ext}' } },",
        "  use: { baseURL: 'http://localhost:3000', trace: 'on-first-retry' },",
        '  projects: [',
        "    { name: 'setup', testMatch: /.*\\.setup\\.ts/ },",
        "    { name: 'chromium', dependencies: ['setup'], use: { ...devices['Desktop Chrome'], locale: 'en-US' } },",
        '  ],',
        '});',
        '',
      ].join('\n'),
      'playwright.config.ts': [
        "import { defineConfig } from '@playwright/test';",
        "import base from './base.config';",
        '',
        'export default defineConfig(base, {',
        '  retries: 2,',
        '  expect: { timeout: 10_000 },',
        "  use: { trace: 'retain-on-failure' },",
        '  projects: [',
        "    { name: 'chromium', grep: /@smoke/, use: { locale: 'de-DE' } },",
        "    { name: 'api', testMatch: /.*\\.api\\.ts/ },",
        '  ],',
        '});',
        '',
      ].join('\n'),
      'e2e/auth.setup.ts': [
        "import { test as setup } from '@playwright/test';",
        "setup('signs in as a trader', async ({ page }) => { await page.goto('/login'); });",
        '',
      ].join('\n'),
      'e2e/orders.spec.ts': [
        "import { expect, test } from '@playwright/test';",
        "test('places a limit order @smoke', async ({ page }) => { await expect(page).toHaveScreenshot('ticket.png'); });",
        "test('cancels an order', async ({ page }) => { await page.goto('/orders'); });",
        '',
      ].join('\n'),
    });
    const inventory = await scan({ root, framework: 'playwright' });
    const recording = { trace: { value: 'retain-on-failure', source: null }, video: null, screenshot: null };
    expect(inventory.configs[0].projects).toEqual([
      { name: 'setup', testDir: 'e2e', dependencies: [], recording },
      { name: 'chromium', testDir: 'e2e', dependencies: ['setup'], recording },
      { name: 'api', testDir: 'e2e', dependencies: [], recording },
    ]);
    expect(inventory.tests.map((test) => [test.title, test.projects, test.hasUnfollowedDependencies])).toEqual([
      ['signs in as a trader', ['setup'], false],
      ['places a limit order @smoke', ['chromium'], true],
      ['cancels an order', [], false],
    ]);
  });

  it('warns about a config it cannot parse or find the default export of, and still lists it', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/playwright.config.ts': "export default defineConfig({ testDir: '.' );\n",
      'tests/orders.spec.ts': SPEC,
      'e2e/playwright.config.ts': "export const config = { testDir: '.' };\n",
      'e2e/checkout.spec.ts': SPEC,
      'admin/playwright.config.ts': 'export default defineConfig({\n',
      'admin/users.spec.ts': SPEC,
    });
    const patterns = ['tests/*.spec.ts', 'e2e/*.spec.ts', 'admin/*.spec.ts'];
    const inventory = await scan({ root, patterns, framework: 'playwright' });
    expect(inventory.configs.map((config) => config.relativeFilePath)).toEqual([
      'admin/playwright.config.ts',
      'e2e/playwright.config.ts',
      'tests/playwright.config.ts',
    ]);
    expect(inventory.diagnostics).toEqual([
      {
        code: 'config-value-unknown',
        level: 'warning',
        message:
          'The config could not be parsed: Expected `}` but found `EOF`, so the scan reads none of its settings.',
        relativeFilePath: 'admin/playwright.config.ts',
        lineStart: 2,
        columnStart: 1,
        testId: null,
        source: null,
      },
      {
        code: 'config-value-unknown',
        level: 'warning',
        message: 'The config has no default export the scan can find, so the scan reads none of its settings.',
        relativeFilePath: 'e2e/playwright.config.ts',
        lineStart: null,
        columnStart: null,
        testId: null,
        source: null,
      },
      {
        code: 'config-value-unknown',
        level: 'warning',
        message:
          'The config could not be parsed: Expected `,` or `}` but found `)`, so the scan reads none of its settings.',
        relativeFilePath: 'tests/playwright.config.ts',
        lineStart: 1,
        columnStart: 44,
        testId: null,
        source: ')',
      },
    ]);
  });

  it('leaves out a config name that is a link to itself, as the runners do', async () => {
    const root = project({ 'package.json': VITEST_PACKAGE, 'tests/fees.test.ts': UNIT });
    symlinkSync('vitest.config.ts', path.join(root, 'vitest.config.ts'));
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.configs).toEqual([]);
  });

  it('reports a config that fails to read unexpectedly, and goes on with the scan', async () => {
    const spy = vi.spyOn(Values.prototype, 'constantOf').mockImplementation(() => {
      throw new RangeError('Maximum call stack size exceeded');
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.config.ts': 'const config = { test: { globals: true } };\nexport default config;\n',
      'tests/fees.test.ts': UNIT,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.tests).toHaveLength(1);
    expect(
      inventory.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.relativeFilePath, diagnostic.message]),
    ).toEqual([
      [
        'internal-error',
        'vitest.config.ts',
        'Reading the config failed unexpectedly: Maximum call stack size exceeded, so the scan reads none of its settings.',
      ],
    ]);
  });

  it('reads a config that nests far deeper than real ones', async () => {
    const depth = 3000;
    const nested = `${'{ retry: '.repeat(depth)}1${' }'.repeat(depth)}`;
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.config.ts': `export default { test: { globals: true, extra: ${nested} } };\n`,
      'tests/fees.test.ts': "describe('fees', () => {\n  it('charges the minimum', () => {});\n});\n",
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.code)).not.toContain('globals-not-enabled');
  });

  it('reads a constant used many times once, however deep the uses go', async () => {
    const levels = Array.from(
      { length: 40 },
      (_, index) => `const level${index + 1} = { a: level${index}, b: level${index} };`,
    );
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.config.ts': [
        'const level0 = { retry: 1 };',
        ...levels,
        'export default { test: { globals: true, extra: level40 } };',
        '',
      ].join('\n'),
      'tests/fees.test.ts': "describe('fees', () => {\n  it('charges the minimum', () => {});\n});\n",
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.diagnostics).toEqual([]);
  });

  it('reads a config a package script passes that calls a factory from a local module', async () => {
    const root = project({
      'package.json': JSON.stringify({ name: 'trading-desk', private: true, workspaces: ['packages/*'] }),
      'packages/broker/package.json': JSON.stringify({
        name: 'broker',
        scripts: { test: 'vitest --config vitest.node.config.js --run' },
        devDependencies: { vitest: '4.1.0' },
      }),
      'packages/broker/vitest.config.js': `import { defineConfig } from 'vitest/config';

export function createVitestConfig(environment) {
  return defineConfig({
    test: { environment, include: ['**/*.test.ts{,x}'], exclude: ['**/*.ui.test.ts{,x}', '**/node_modules/**'] },
  });
}
`,
      'packages/broker/vitest.node.config.js':
        "import { createVitestConfig } from './vitest.config.js';\n\nexport default createVitestConfig('node');\n",
      'packages/broker/src/routing.test.ts': UNIT,
      'packages/broker/src/blotter.ui.test.tsx': UNIT,
      'packages/broker/src/fills.spec.ts': UNIT,
    });
    const inventory = await scan({ root, framework: 'vitest' });
    expect(inventory.files.map((file) => [file.relativeFilePath, file.config])).toEqual([
      ['packages/broker/src/routing.test.ts', 'packages/broker/vitest.node.config.js'],
    ]);
    // Vitest started in the package without --config would fail on it, so the warning stays.
    expect(inventory.diagnostics.map((diagnostic) => [diagnostic.relativeFilePath, diagnostic.code])).toEqual([
      ['packages/broker/vitest.config.js', 'config-value-unknown'],
    ]);
  });

  it("finds no default export in a config that only has export *, which doesn't pass the default on", async () => {
    const root = project({
      'package.json': VITEST_PACKAGE,
      'vitest.shared.ts': 'export default { test: { globals: true } };\n',
      'vitest.config.ts': "export * from './vitest.shared';\n",
      'tests/fees.test.ts': UNIT,
    });
    const inventory = await scan({ root, patterns: ['tests/*.test.ts'], framework: 'vitest' });
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      'The config has no default export the scan can find, so the scan reads none of its settings.',
    ]);
  });
});

/** A setting as a plain value, with `<unknown>` for one the scan can't work out. */
function plain(setting: Setting | null): unknown {
  if (setting === null) return '<missing>';
  if (setting.kind === 'unknown') return '<unknown>';
  if (setting.kind === 'value') return setting.value;
  if (setting.kind === 'regex') return new RegExp(setting.source, setting.flags);
  if (setting.kind === 'list') return setting.items.map(plain);
  return Object.fromEntries([...setting.keys].map(([key, value]) => [key, plain(value)]));
}

/** The settings of a config written at the root, as the scan reads them for a test file next to it. */
function settingsOf(code: string, framework: Framework = 'vitest'): Setting {
  const root = project({ [`${framework}.config.ts`]: code });
  const config = new Configs(root, framework, moduleResolver(root), null).inFolder(root);
  return (config as NonNullable<typeof config>).settings;
}

describe('the config reader', () => {
  it('merges root aliases like Vite, while aliases deeper than resolve use ordinary list merging', () => {
    const settings = settingsOf(`export default mergeConfig(
      { alias: { '@venue': 'paper' }, test: { alias: ['paper'] } },
      { alias: { '@venue': 'live' }, test: { alias: ['live'] } }
    );`);
    expect(plain(settingAt(settings, ['alias']))).toEqual({ '@venue': 'live' });
    expect(plain(settingAt(settings, ['test', 'alias']))).toEqual(['paper', 'live']);
  });

  it.each([
    ['null', "{ '@venue': 'live' }"],
    ["{ '@venue': 'live' }", 'null'],
  ])('keeps an alias map when the other side is null: %s', (base, over) => {
    const settings = settingsOf(`export default mergeConfig(
      { resolve: { alias: ${base} } }, { resolve: { alias: ${over} } }
    );`);
    expect(plain(settingAt(settings, ['resolve', 'alias']))).toEqual({ '@venue': 'live' });
  });
  it('merges like Vite: lists joined, a single setting taken as a list of one, and null or undefined keeping the base', () => {
    const settings = settingsOf(
      [
        'export default mergeConfig(',
        "  { test: { setupFiles: './tests/setup/clock.ts', environment: null, globals: true } },",
        "  { test: { setupFiles: ['./tests/setup/broker.ts'], environment: 'node', globals: undefined } },",
        ');',
        '',
      ].join('\n'),
    );
    expect(plain(settingAt(settings, ['test']))).toEqual({
      setupFiles: ['./tests/setup/clock.ts', './tests/setup/broker.ts'],
      environment: 'node',
      globals: true,
    });
  });

  it('merges like Playwright: projects by name, the last of each name, and use, expect and build key by key', () => {
    const settings = settingsOf(
      [
        "import { defineConfig } from '@playwright/test';",
        'export default defineConfig(',
        "  { testDir: './e2e', use: { locale: 'en-US' }, build: { external: ['**/fixtures/**'] } },",
        "  { projects: [{ testDir: './e2e/desk', use: { trace: 'on' } }, { testDir: './e2e/blotter' }] },",
        "  { projects: [{ name: 'mobile' }, { name: undefined, use: { locale: 'de-DE' } }], build: { external: [] } },",
        '  { expect: { timeout: 10_000 }, workers: 2 },',
        ');',
        '',
      ].join('\n'),
      'playwright',
    );
    expect(plain(settings)).toEqual({
      testDir: './e2e',
      use: { locale: 'en-US' },
      build: { external: [] },
      projects: [{ testDir: './e2e/blotter', name: undefined, use: { locale: 'de-DE' } }, { name: 'mobile' }],
      expect: { timeout: 10_000 },
      workers: 2,
    });
  });

  it.each([
    ["{ projects: [{ name: 'chromium' }] }, { projects: [{ name: process.env.BROWSER }] }", '<unknown>'],
    ["{ projects: [{ name: process.env.BROWSER }] }, { projects: [{ name: 'chromium' }] }", '<unknown>'],
    ["{ projects: process.env.CI ? [] : [{ name: 'chromium' }] }, { projects: [{ name: 'chromium' }] }", '<unknown>'],
    ["{ projects: [{ name: 'chromium' }] }, { projects: process.env.CI ? [] : [{ name: 'webkit' }] }", '<unknown>'],
    ["{ projects: [{ name: 'chromium' }] }, { projects: undefined }", undefined],
    ["{ projects: [{ name: 'chromium' }] }, { retries: 2 }", [{ name: 'chromium' }]],
    ["{ projects: null }, { projects: [{ name: 'chromium' }] }", [{ name: 'chromium' }]],
    ["{ retries: 2 }, { projects: [{ name: 'chromium' }] }", [{ name: 'chromium' }]],
    ["{ projects: [{ name: 'chromium' }] }, { ...process.env.OVERRIDES }", '<unknown>'],
    ["{ projects: [{ name: 'chromium' }] }, process.env.CI ? { retries: 2 } : {}", '<unknown>'],
  ])("merges Playwright's projects of defineConfig(%s) as %j", (configs, expected) => {
    const settings = settingsOf(
      `import { defineConfig } from '@playwright/test';\nexport default defineConfig(${configs});\n`,
      'playwright',
    );
    expect(plain(settingAt(settings, ['projects']))).toEqual(expected);
  });

  it("knows only the file settings of Vitest's configDefaults", () => {
    const settings = settingsOf(
      "import { configDefaults } from 'vitest/config';\nexport default { test: { testTimeout: configDefaults.testTimeout, sequence: configDefaults.typecheck.checker, exclude: configDefaults.exclude } };\n",
    );
    expect(plain(settingAt(settings, ['test']))).toEqual({
      testTimeout: '<unknown>',
      sequence: '<unknown>',
      exclude: ['**/node_modules/**', '**/.git/**'],
    });
  });

  it('takes defaultExclude from vitest/config, and nothing else it exports', () => {
    const settings = settingsOf(
      "import { coverageConfigDefaults, defaultExclude } from 'vitest/config';\nexport default { test: { exclude: defaultExclude, coverage: coverageConfigDefaults } };\n",
    );
    expect(plain(settingAt(settings, ['test']))).toEqual({
      exclude: ['**/node_modules/**', '**/.git/**'],
      coverage: '<unknown>',
    });
  });

  it('takes the keys a config changes after writing it as unknown, and the whole of one Object.assign() changes', () => {
    const settings = settingsOf(
      [
        "const config = { test: { globals: false, environment: 'node' }, mode: 'test', root: '.' };",
        'config.test.globals = true;',
        "config['mode'] += '-ci';",
        'delete config.root;',
        'function local() {',
        "  const config = { cacheDir: '.cache' };",
        "  config.cacheDir = '.local';",
        '}',
        'const shared = { retry: 2 };',
        'Object.assign(shared, { retry: 3 });',
        "const reporters = ['default'];",
        "reporters.push('junit');",
        "process.env.TZ = 'UTC';",
        'loadEnv().CI = true;',
        "const method = 'toString';",
        'config[method]();',
        'export default { ...config, shared, reporters };',
        '',
      ].join('\n'),
    );
    expect(plain(settings)).toEqual({
      test: '<unknown>',
      mode: '<unknown>',
      root: '<unknown>',
      shared: '<unknown>',
      reporters: '<unknown>',
    });
  });

  it("reads what a function the config declares returns, with its parameters bound to the call's arguments", () => {
    const arrow = settingsOf(`import { defineConfig } from 'vitest/config';
const createConfig = (environment) => defineConfig({ test: { environment, include: ['src/**/*.test.ts'] } });
export default createConfig('node');
`);
    expect(plain(settingAt(arrow, ['test']))).toEqual({ environment: 'node', include: ['src/**/*.test.ts'] });
    const declared = settingsOf(`const shared = { retry: 2 };
export default makeConfig();
function makeConfig() {
  if (process.env.CI) return { test: { ...shared, bail: 1 } };
  return { test: shared };
}
`);
    expect(plain(declared)).toBe('<unknown>');
    const single = settingsOf(`const shared = { retry: 2 };
export default makeConfig();
function makeConfig() {
  return { test: shared };
}
`);
    expect(plain(settingAt(single, ['test', 'retry']))).toBe(2);
  });

  it('follows a factory a local module exports by name or passes on from another module', () => {
    const config = "import { createConfig } from './configs.ts';\nexport default createConfig('node');\n";
    const factory =
      "function createConfig(environment) {\n  return { test: { environment, include: ['src/**/*.test.ts'] } };\n}\n";
    const settingsIn = (files: Record<string, string>) => {
      const root = project({ 'vitest.config.ts': config, ...files });
      return (new Configs(root, 'vitest', moduleResolver(root), null).inFolder(root) as { settings: Setting }).settings;
    };
    const named = settingsIn({ 'configs.ts': `${factory}export { createConfig };\n` });
    expect(plain(settingAt(named, ['test', 'include']))).toEqual(['src/**/*.test.ts']);
    const passedOn = settingsIn({
      'configs.ts': "export { createConfig } from './settlement.ts';\n",
      'settlement.ts': `export ${factory}`,
    });
    expect(plain(settingAt(passedOn, ['test', 'include']))).toEqual(['src/**/*.test.ts']);
  });

  it('stops at a config function that calls itself', () => {
    const settings = settingsOf('function makeConfig() {\n  return makeConfig();\n}\nexport default makeConfig();\n');
    expect(plain(settings)).toBe('<unknown>');
  });

  it('finds no key under a value', () => {
    const settings = settingsOf("export default { test: { environment: 'node' } };\n");
    expect(plain(settingAt(settings, ['test', 'environment', 'name']))).toBe('<missing>');
  });

  it('spreads nothing for null, undefined or false, as JavaScript does', () => {
    const settings = settingsOf(
      "const extra = undefined;\nexport default { test: { globals: true, ...extra, ...null, ...false, environment: 'node' } };\n",
    );
    expect(plain(settingAt(settings, ['test']))).toEqual({ globals: true, environment: 'node' });
  });

  it('keeps what both sides of a condition agree on in a spread, and only that', () => {
    const settings = settingsOf(
      [
        'export default {',
        '  test: {',
        '    globals: true,',
        "    environment: 'node',",
        "    ...(process.env.CI ? { retry: 2, environment: 'node' } : { retry: 0 }),",
        "    ...(process.env.CI && { reporters: ['junit'] }),",
        '  },',
        '};',
        '',
      ].join('\n'),
    );
    expect(plain(settingAt(settings, ['test']))).toEqual({
      globals: true,
      environment: 'node',
      retry: '<unknown>',
      reporters: '<unknown>',
    });
  });

  it('compares the objects both sides of a condition set, key by key', () => {
    const settings = settingsOf(
      [
        'export default {',
        "  test: { environment: 'jsdom' },",
        "  ...(process.env.CI ? { test: { globals: true, retry: 2 }, cacheDir: '.ci' } : { test: { globals: true } }),",
        '};',
        '',
      ].join('\n'),
    );
    expect(plain(settings)).toEqual({ test: { globals: true, retry: '<unknown>' }, cacheDir: '<unknown>' });
  });
});
