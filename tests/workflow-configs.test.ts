import { symlinkSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { scan } from '../src/index.ts';
import { project, VITEST_PACKAGE } from './project.ts';

const files = {
  'package.json': VITEST_PACKAGE,
  'vitest.config.ts': "export default { test: { include: ['unit/**'] } };",
  'packages/trading/integration.ts': "export default { test: { include: ['checks/**/*.spec.ts'] } };",
  'packages/trading/checks/fees.spec.ts': "import { test } from 'vitest'; test('charges an exchange fee', () => {});",
};

describe('runner configs selected in GitHub Actions', () => {
  it('collects a spec from an explicitly selected config relative to the job working directory', async () => {
    const root = project({
      ...files,
      '.github/workflows/trading.yml': [
        'defaults:',
        '  run:',
        '    working-directory: packages',
        'jobs:',
        '  integration:',
        '    runs-on: ubuntu-latest',
        '    defaults:',
        '      run:',
        '        working-directory: packages/trading',
        '    steps:',
        '      - name: Check settlement',
        '        run: pnpm exec vitest run -c integration.ts',
      ].join('\n'),
    });
    const result = await scan({ root, framework: 'vitest' });
    expect(result.tests.map(({ fullName }) => fullName)).toEqual(['charges an exchange fee']);
    expect(result.files[0].config).toBe('packages/trading/integration.ts');
  });

  it('keeps membership unknown when a workflow computes the runner config', async () => {
    const root = project({
      ...files,
      '.github/workflows/trading.yaml': [
        'jobs:',
        '  integration:',
        '    steps:',
        '      - run: vitest run --config "$CONFIG"',
      ].join('\n'),
    });
    const result = await scan({ root, framework: 'vitest', patterns: ['**/*.spec.ts'] });
    expect(result.diagnostics.map(({ code, relativeFilePath }) => [code, relativeFilePath])).toContainEqual([
      'config-value-unknown',
      '.github/workflows/trading.yaml',
    ]);
    expect(result.tests[0].projects).toBeNull();
  });
});

it.each([
  [
    'step override',
    [
      'defaults: # workflow defaults',
      '  run:',
      '    working-directory: wrong',
      'jobs:',
      '  fees:',
      '    steps:',
      '    - run: >-',
      '        npx vitest run',
      '        --config=integration.ts',
      '      working-directory: "packages/trading"',
    ],
  ],
  [
    'literal block',
    [
      'jobs:',
      '  fees:',
      '    steps:',
      '      -',
      '        run: |',
      '          cd packages/trading',
      '          pnpm vitest run --config integration.ts',
    ],
  ],
  [
    'workflow default',
    [
      'defaults:',
      '  run:',
      '    working-directory: packages/trading',
      'jobs:',
      '  fees:',
      '    steps:',
      '      - run: vitest run -c integration.ts',
    ],
  ],
])('collects the workflow config from a %s', async (_case, lines) => {
  const root = project({ ...files, '.github/workflows/ci.yml': lines.join('\n') });
  const result = await scan({ root, framework: 'vitest', patterns: ['**/*.spec.ts'] });
  expect(result.files[0].config).toBe('packages/trading/integration.ts');
});

it('ignores plain invocations, commands printed by other steps, and non-workflow files', async () => {
  const root = project({
    ...files,
    '.github/workflows/README.md': 'jobs:\n  fees:\n    steps:\n      - run: vitest -c packages/trading/integration.ts',
    '.github/workflows/ci.yml': [
      'name: Exchange fees',
      'jobs:',
      '  check:',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - uses: *extra',
      '      - shell: *projectShell',
      '        run: vitest -c integration.ts',
      '      - run: pnpm vitest',
      '          run',
      '      - run: |',
      '          cat <<END',
      '          vitest -c packages/trading/integration.ts',
      '          END',
      '      - run: null',
      '      - run: &shared',
      '      - uses: trading/example@v1',
      '        with:',
      '          run: vitest run --config packages/trading/integration.ts',
    ].join('\n'),
  });
  const result = await scan({ root, framework: 'vitest', patterns: ['**/*.spec.ts'] });
  expect(result.diagnostics.map(({ code }) => code)).toEqual(['file-not-run']);
});

it.each([
  ['dynamic directory', ['working-directory: ${{ matrix.folder }}', 'run: vitest -c integration.ts']],
  ['aliased directory', ['working-directory: *dir', 'run: vitest -c integration.ts']],
  ['outside checkout', ['working-directory: ../', 'run: vitest -c integration.ts']],
  ['outside runner root', ['run: vitest -r ../ -c integration.ts']],
  ['outside config', ['run: vitest -c ../integration.ts']],
  ['unset config', ['run: vitest --config']],
])('reports an unknown workflow selection for %s', async (_case, entries) => {
  const root = project({
    ...files,
    '.github/workflows/ci.yml': [
      'jobs:',
      '  fees:',
      '    steps:',
      '      - name: Test fees',
      ...entries.map((entry) => '        ' + entry),
    ].join('\n'),
  });
  const result = await scan({ root, framework: 'vitest', patterns: ['**/*.spec.ts'] });
  expect(result.diagnostics.map(({ code }) => code)).toEqual(['config-value-unknown']);
});

it.each([
  ['disabled job', ['    if: false', '    steps:', '      - run: vitest -c packages/trading/integration.ts']],
  [
    'disabled step',
    ['    steps:', '      - if: ${{ false }}', '        run: vitest -c packages/trading/integration.ts'],
  ],
  [
    'another checkout',
    [
      '    steps:',
      '      - uses: actions/checkout@v4',
      '        with:',
      '          repository: trading/orders-example',
      '      - run: vitest -c packages/trading/integration.ts',
    ],
  ],
  ['custom shell', ['    steps:', '      - shell: python', '        run: vitest -c packages/trading/integration.ts']],
  ['missing config', ['    steps:', '      - run: vitest -c missing.ts']],
  ['missing folder', ['    steps:', '      - working-directory: missing', '        run: vitest -c integration.ts']],
  ['reusable workflow', ['    uses: ./.github/workflows/checks.yml']],
  [
    'exec with an assignment for its executable',
    ['    steps:', '      - run: exec CI=true vitest -c packages/trading/integration.ts'],
  ],
])('keeps an excluded file when a %s provides no collection route', async (_case, lines) => {
  const root = project({ ...files, '.github/workflows/check.yml': ['jobs:', '  fees:', ...lines].join('\n') });
  const { diagnostics } = await scan({ root, framework: 'vitest', patterns: ['**/*.spec.ts'] });
  expect(diagnostics.map(({ code }) => code)).toEqual(['file-not-run']);
});

it('keeps membership unknown for a project test launcher that chooses a config', async () => {
  const root = project({
    ...files,
    '.github/workflows/check.yml':
      'jobs:\n  fees:\n    steps:\n      - run: node scripts/run-tests.js --config "$CONFIG"',
    'scripts/run-tests.js': 'import "./trading.js";',
  });
  const { diagnostics } = await scan({ root, framework: 'vitest', patterns: ['**/*.spec.ts'] });
  expect(diagnostics.map(({ code }) => code)).toEqual(['config-value-unknown']);
});

it.each(['pnpm -C packages/trading exec', 'pnpm --dir packages/trading exec', 'pnpm --dir=packages/trading'])(
  'resolves a config from %s',
  async (command) => {
    const root = project({
      ...files,
      '.github/workflows/check.yml':
        'jobs:\n  fees:\n    steps:\n      - run: ' + command + ' vitest -r . -c integration.ts',
    });
    expect((await scan({ root, framework: 'vitest' })).tests.map((t) => t.fullName)).toEqual([
      'charges an exchange fee',
    ]);
  },
);

it.each([
  'pnpm --dir "$FOLDER" exec vitest -c integration.ts',
  'cd ../ && pnpm -C trading exec vitest -c integration.ts',
  'pnpm -C ../ exec vitest -c integration.ts',
  'vitest run -c integration.ts ${{ matrix.spec }}',
])('retains unknown membership for %s', async (command) => {
  const root = project({
    ...files,
    '.github/workflows/check.yaml': 'jobs:\n  fees:\n    steps:\n      - run: ' + command,
  });
  expect(
    (await scan({ root, framework: 'vitest', patterns: ['**/*.spec.ts'] })).diagnostics.map((d) => d.code),
  ).toEqual(['config-value-unknown']);
});

it('skips an invocation when the pnpm directory does not exist', async () => {
  const root = project({
    ...files,
    '.github/workflows/check.yml':
      'jobs:\n  fees:\n    steps:\n      - run: pnpm -C missing exec vitest -c integration.ts',
  });
  expect(
    (await scan({ root, framework: 'vitest', patterns: ['**/*.spec.ts'] })).diagnostics.map((d) => d.code),
  ).toEqual(['file-not-run']);
});

it('keeps the default file set when one workflow step filters an ordinary config', async () => {
  const root = project({
    ...files,
    '.github/workflows/check.yml': 'jobs:\n  fees:\n    steps:\n      - run: vitest run -c vitest.config.ts unrelated',
    'unit/fees.spec.ts': files['packages/trading/checks/fees.spec.ts'],
  });
  expect((await scan({ root, framework: 'vitest' })).tests.map((t) => t.relativeFilePath)).toEqual([
    'unit/fees.spec.ts',
  ]);
});

it('reads a Playwright config selected by pnpm in a subfolder', async () => {
  const root = project({
    '.github/workflows/visual.yml':
      '---\njobs:\n  visual:\n    steps:\n      - uses: actions/checkout@v4\n      - run: pnpm -C e2e exec playwright test -c playwright.visual.config.ts',
    'e2e/playwright.config.ts': "export default { testDir:'./smoke' };",
    'e2e/playwright.visual.config.ts': "export default { testDir:'./visual' };",
    'e2e/visual/orders.spec.ts': "import {test} from '@playwright/test'; test('shows the order ticket', async()=>{});",
  });
  expect(
    (await scan({ root, framework: 'playwright', frameworkVersion: '1.63.0' })).files.map((f) => [
      f.relativeFilePath,
      f.config,
    ]),
  ).toEqual([['e2e/visual/orders.spec.ts', 'e2e/playwright.visual.config.ts']]);
});

it('keeps a config reached through a directory link outside the checkout unknown', async () => {
  const root = project({
    ...files,
    '.github/workflows/ci.yml': 'jobs:\n  orders:\n    steps:\n      - run: vitest -c linked/orders.ts',
  });
  const external = project({ 'orders.ts': "export default {test:{include:['**/*.spec.ts']}};" });
  symlinkSync(external, path.join(root, 'linked'), 'junction');
  expect(
    (await scan({ root, framework: 'vitest', patterns: ['**/*.spec.ts'] })).diagnostics.map((d) => d.code),
  ).toEqual(['config-value-unknown']);
});

const reusable = [
  'on:',
  '  workflow_call:',
  '    inputs:',
  '      config:',
  '        type: string',
  'jobs:',
  '  fees:',
  '    steps:',
  '      - working-directory: packages/trading',
  '        run: vitest run -c "${{ inputs.config }}"',
].join('\n');

it.each(['.', '$'])('collects a config passed by a local reusable workflow caller with %s/', async (prefix) => {
  const root = project({
    ...files,
    '.github/workflows/check.yml': reusable,
    '.github/workflows/ci.yml': [
      'jobs:',
      '  fees:',
      '    uses: ' + prefix + '/.github/workflows/check.yml',
      '    with:',
      '      config: integration.ts',
    ].join('\n'),
  });
  expect((await scan({ root, framework: 'vitest' })).files.map((f) => f.config)).toContain(
    'packages/trading/integration.ts',
  );
});

it('collects a config selected by a runner launched with shell exec', async () => {
  const root = project({
    ...files,
    '.github/workflows/ci.yml':
      'jobs:\n  fees:\n    steps:\n      - run: cd packages/trading && exec npx vitest run -c integration.ts',
  });
  expect((await scan({ root, framework: 'vitest' })).files.map((f) => f.config)).toContain(
    'packages/trading/integration.ts',
  );
});

it.each([
  ['dynamic input', '    with:\n      config: ${{ matrix.config }}', reusable],
  ['unknown input', '    with:\n      config: integration.ts', reusable.replace('inputs.config', 'inputs.other')],
  ['missing value', '', reusable],
  ['non-string input', '    with:\n      config: integration.ts', reusable.replace('type: string', 'type: number')],
  ['remote caller', 'REMOTE', reusable],
  ['nonliteral caller', 'ALIAS', reusable],
  ['disabled caller', '    if: false\n    with:\n      config: integration.ts', reusable],
  ['inline options', '    with: { config: integration.ts }', reusable],
])('keeps a reusable workflow selection unknown for a %s', async (_name, options, workflow) => {
  const uses =
    options === 'REMOTE'
      ? 'vendor/actions/.github/workflows/check.yml@main'
      : options === 'ALIAS'
        ? '*reference'
        : './.github/workflows/check.yml';
  const root = project({
    ...files,
    '.github/workflows/check.yml': workflow,
    '.github/workflows/call.yml': [
      'jobs:',
      '  fees:',
      '    uses: ' + uses,
      options.startsWith(' ') ? options : '',
    ].join('\n'),
  });
  expect(
    (await scan({ root, framework: 'vitest', patterns: ['**/*.spec.ts'] })).diagnostics.map((d) => d.code),
  ).toContain('config-value-unknown');
});

it('reads a reusable workflow default while retaining unknown membership for a separate event', async () => {
  const root = project({
    ...files,
    '.github/workflows/call.yml': 'jobs:\n  fees:\n    uses: ./.github/workflows/check.yml',
    '.github/workflows/check.yml': reusable
      .replace('  workflow_call:', '  push:\n  workflow_call:')
      .replace('type: string', 'type: string\n        default: integration.ts'),
  });
  const result = await scan({ root, framework: 'vitest' });
  expect(result.files.map((f) => f.config)).toContain('packages/trading/integration.ts');
  expect(result.diagnostics.map((d) => d.code)).toContain('config-value-unknown');
});

it('retains a second caller and an opaque launcher reached through exec', async () => {
  const root = project({
    ...files,
    '.github/workflows/check.yml': reusable,
    '.github/workflows/ci.yml': [
      'jobs:',
      '  unit:',
      '    uses: ./.github/workflows/check.yml',
      '    with:',
      '      config: missing.ts',
      '  integration:',
      '    uses: ./.github/workflows/check.yml',
      '    with:',
      '      config: integration.ts',
      '  other:',
      '    steps:',
      '      - run: exec node scripts/run-tests.js -c "$CONFIG"',
    ].join('\n'),
  });
  const result = await scan({ root, framework: 'vitest' });
  expect(result.files.map((f) => f.config)).toContain('packages/trading/integration.ts');
  expect(result.diagnostics.map((d) => [d.code, d.relativeFilePath])).toContainEqual([
    'config-value-unknown',
    '.github/workflows/ci.yml',
  ]);
});

it.each([
  ['quoted trigger', reusable.replace('on:', '"on":')],
  ['quoted type', reusable.replace('type: string', "type: 'string'")],
  ['commented type', reusable.replace('type: string', 'type: string # a config path')],
])('reads the reusable config input with a %s', async (_label, workflow) => {
  const root = project({
    ...files,
    '.github/workflows/check.yml': workflow,
    '.github/workflows/ci.yml':
      'jobs:\n  fees:\n    uses: ./.github/workflows/check.yml\n    with:\n      config: integration.ts',
  });
  expect((await scan({ root, framework: 'vitest' })).files.map((f) => f.config)).toContain(
    'packages/trading/integration.ts',
  );
});

const feesRun = 'vitest run -c integration.ts';

it.each([
  ['comment with a command', ['true # later; ' + feesRun], false],
  ['comment with a heredoc marker', ['true # <<NOTES', feesRun], true],
  ['comment after AND', ['false && # optional', feesRun], false],
  ['continued AND', ['false &&', feesRun], false],
  ['continued OR', ['true ||', feesRun], false],
  ['quoted hash', ["echo '# marker'; " + feesRun], true],
  ['hash within a word', ['echo fee#schedule; ' + feesRun], true],
  ['escaped hash', ['echo \\#; ' + feesRun], true],
  ['quoted heredoc marker', ["echo '<<NOTES'; " + feesRun], true],
  ['quoted shell keywords', ["echo 'note; if optional'; " + feesRun], true],
  ['unquoted heredoc', ['cat<<NOTES', feesRun, 'NOTES'], false],
  ['shell conditional', ['if false; then', feesRun, 'fi'], false],
  ['semicolon at end of line', ['true;', feesRun], true],
  ['pipe across lines', ['exec true |', 'cat', feesRun], true],
])('applies shell word boundaries in a literal workflow block with a %s', async (_name, commands, runs) => {
  const root = project({
    ...files,
    '.github/workflows/ci.yml': [
      'jobs:',
      '  fees:',
      '    steps:',
      '      - working-directory: packages/trading',
      '        run: |',
      ...commands.map((cmd) => '          ' + cmd),
    ].join('\n'),
  });
  expect((await scan({ root, framework: 'vitest' })).tests.length).toBe(runs ? 1 : 0);
});

it.each([
  ['bash', '--', true],
  ['bash', '-l', true],
  ['bash', '-c', true],
  ['bash', '-cl', true],
  ['bash', '-a fees', true],
  ['bash', '-la fees', true],
  ['bash', '-afees', true],
  ['bash', '-x', false],
  ['sh', '-l', false],
  ['sh', '--', false],
])('checks the %s exec option %s before choosing the runner', async (shell, option, runs) => {
  const root = project({
    ...files,
    '.github/workflows/ci.yml': [
      'jobs:',
      '  fees:',
      '    steps:',
      '      - working-directory: packages/trading',
      '        shell: ' + shell,
      '        run: exec ' + option + ' ' + feesRun,
    ].join('\n'),
  });
  expect((await scan({ root, framework: 'vitest' })).tests.length).toBe(runs ? 1 : 0);
});
