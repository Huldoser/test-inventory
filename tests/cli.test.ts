import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { HELP, run } from '../src/cli.ts';
import { scanSource, type Inventory } from '../src/index.ts';
import { toolVersion } from '../src/version.ts';
import { expectValidInventory } from './helpers.ts';
import { PLAYWRIGHT_PACKAGE, project } from './project.ts';

const SPEC =
  "import { test } from '@playwright/test';\ntest.describe('orders', () => {\n  test('fills', async () => {});\n});\n";

async function cli(argv: string[], cwd: string) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: string[] = [];
  const err: string[] = [];
  stdout.on('data', (chunk: Buffer) => out.push(chunk.toString()));
  stderr.on('data', (chunk: Buffer) => err.push(chunk.toString()));
  const code = await run(argv, { stdout, stderr, cwd });
  return { code, stdout: out.join(''), stderr: err.join('') };
}

async function related(argv: string[], cwd: string, input: string) {
  const stdout = new PassThrough();
  const out: string[] = [];
  stdout.on('data', (chunk: Buffer) => out.push(chunk.toString()));
  const code = await run(argv, { stdout, stderr: new PassThrough(), cwd, stdin: Readable.from([input]) });
  return { code, inventory: JSON.parse(out.join('')) as Inventory };
}

describe('run', () => {
  it('compares saved JSON scans and writes Markdown to a file', async () => {
    const before = scanSource({ code: SPEC, framework: 'playwright', relativeFilePath: 'tests/orders.spec.ts' });
    const after = scanSource({
      code: SPEC.replace("'fills'", "'fills a market order'"),
      framework: 'playwright',
      relativeFilePath: 'tests/orders.spec.ts',
    });
    const root = project({ 'before.json': JSON.stringify(before), 'after.json': JSON.stringify(after) });
    const result = await cli(['diff', 'before.json', 'after.json', '--pretty'], root);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ summary: { renamed: 1 } });
    const compact = await cli(['diff', 'before.json', 'after.json'], root);
    expect(compact.stdout.split('\n')).toHaveLength(2);
    expect(await cli(['diff', 'before.json', 'after.json', '--format', 'markdown', '-o', 'changes.md'], root)).toEqual({
      code: 0,
      stdout: '',
      stderr: '',
    });
    expect(readFileSync(path.join(root, 'changes.md'), 'utf8')).toContain('fills a market order');
  });

  it.each([
    [['diff'], 'pass two inventory files'],
    [['diff', 'before.json', 'after.json', '--format', 'jsonl'], '--format must be json, markdown or sarif'],
    [['diff', 'before.json', 'after.json', '--format', 'markdown', '--pretty'], '--pretty indents JSON'],
    [['diff', '--unknown'], 'Unknown option'],
    [['diff', 'missing.json', 'after.json'], 'could not read missing.json'],
    [['diff', 'malformed.json', 'after.json'], 'malformed.json is not a JSON inventory'],
    [['diff', 'incomplete.json', 'after.json'], 'before must be a complete schema v1'],
    [['diff', 'before.json', 'after.json', '-o', 'absent/changes.json'], 'could not write absent/changes.json'],
  ])('rejects invalid diff arguments %j', async (args, message) => {
    const before = scanSource({ code: SPEC, framework: 'playwright', relativeFilePath: 'tests/orders.spec.ts' });
    const root = project({
      'before.json': JSON.stringify(before),
      'after.json': JSON.stringify(before),
      'malformed.json': '{',
      'incomplete.json': '{}',
    });
    const result = await cli(args, root);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
  });

  it('shows diff help without reading a saved inventory', async () => {
    const result = await cli(['diff', '--help'], '.');
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('test-inventory diff old.json new.json');
  });

  it('ends diff output quietly when the reader closes the pipe', async () => {
    const before = scanSource({ code: SPEC, framework: 'playwright', relativeFilePath: 'tests/orders.spec.ts' });
    const root = project({ 'before.json': JSON.stringify(before) });
    const stdout = new Writable({
      write(_chunk, _encoding, callback) {
        callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      },
    });
    expect(await run(['diff', 'before.json', 'before.json'], { stdout, stderr: new PassThrough(), cwd: root })).toBe(0);
  });

  it('reports a failed standard-output stream for a diff', async () => {
    const before = scanSource({ code: SPEC, framework: 'playwright', relativeFilePath: 'tests/orders.spec.ts' });
    const root = project({ 'before.json': JSON.stringify(before) });
    const stdout = new Writable().destroy(Object.assign(new Error('write EIO'), { code: 'EIO' }));
    stdout.on('error', () => undefined);
    const stderr = new PassThrough();
    const messages: string[] = [];
    stderr.on('data', (chunk: Buffer) => messages.push(chunk.toString()));
    expect(await run(['diff', 'before.json', 'before.json'], { stdout, stderr, cwd: root })).toBe(2);
    expect(messages.join('')).toContain('could not write the output');
  });
  it('writes compact JSON with a final newline to standard output', async () => {
    const root = project({ 'package.json': PLAYWRIGHT_PACKAGE, 'tests/orders.spec.ts': SPEC });
    const result = await cli(['tests/**/*.spec.ts', '--framework', 'playwright'], root);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout.endsWith('}\n')).toBe(true);
    expect(result.stdout.split('\n')).toHaveLength(2);
    const inventory = JSON.parse(result.stdout) as unknown;
    expectValidInventory(inventory);
    expect(inventory).toMatchObject({ framework: 'playwright', summary: { testCount: 1 } });
  });

  it('writes indented JSON to a file, with paths relative to --root', async () => {
    const root = project({ 'web/package.json': PLAYWRIGHT_PACKAGE, 'web/tests/orders.spec.ts': SPEC });
    const result = await cli(
      [
        'tests/**/*.spec.ts',
        '--framework=playwright',
        '--root',
        'web',
        '--pretty',
        '-o',
        'inventory.json',
        '--comments',
        'all',
      ],
      root,
    );
    expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
    const text = readFileSync(path.join(root, 'inventory.json'), 'utf8');
    expect(text).toBe(`${JSON.stringify(JSON.parse(text), null, 2)}\n`);
    expect(JSON.parse(text)).toMatchObject({ tests: [{ relativeFilePath: 'tests/orders.spec.ts' }] });
    // The file is written next to its place and renamed when complete, so nothing else is left in the folder.
    expect(readdirSync(root).sort()).toEqual(['inventory.json', 'web']);
  });

  it('leaves no file behind when the output cannot be put in place', async () => {
    const root = project({ 'package.json': PLAYWRIGHT_PACKAGE, 'tests/orders.spec.ts': SPEC });
    // The output path is a folder, so the finished file cannot be renamed to it.
    const result = await cli(['tests/*.spec.ts', '--framework', 'playwright', '-o', 'tests'], root);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^test-inventory: could not write tests: /);
    expect(readdirSync(root).sort()).toEqual(['package.json', 'tests']);
  });

  it('says on standard error when no file matches, and still writes the inventory', async () => {
    const root = project({ 'package.json': PLAYWRIGHT_PACKAGE, 'tests/orders.spec.ts': SPEC });
    const result = await cli(['e2e/**/*.spec.ts', '--framework', 'playwright'], root);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('test-inventory: no test files match "e2e/**/*.spec.ts" in the root.\n');
    expect(JSON.parse(result.stdout)).toMatchObject({ summary: { fileCount: 0 } });
  });

  it.each([
    [
      'ends quietly when the reader closes the pipe',
      () =>
        new Writable({
          write(_chunk, _encoding, callback) {
            callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
          },
        }),
      0,
      '',
    ],
    [
      'reports output that failed before the scan wrote to it',
      () => new Writable().destroy(Object.assign(new Error('write EIO'), { code: 'EIO' })),
      2,
      'test-inventory: could not write the output: error (EIO).\n',
    ],
  ])('%s', async (_, output, exitCode, message) => {
    const root = project({ 'package.json': PLAYWRIGHT_PACKAGE, 'tests/orders.spec.ts': SPEC });
    const stdout = output();
    stdout.on('error', () => undefined);
    const stderr = new PassThrough();
    const err: string[] = [];
    stderr.on('data', (chunk: Buffer) => err.push(chunk.toString()));
    const result = await run(['tests/*.spec.ts', '--framework', 'playwright'], { stdout, stderr, cwd: root });
    expect(result).toBe(exitCode);
    expect(err.join('')).toBe(message);
  });

  it('passes --ignore and --framework-version to the scan', async () => {
    const root = project({ 'tests/orders.spec.ts': SPEC, 'tests/old/legacy.spec.ts': SPEC });
    const result = await cli(
      ['tests/**/*.spec.ts', '--framework', 'playwright', '--ignore', 'tests/old/**', '--framework-version', '1.42.1'],
      root,
    );
    expect(JSON.parse(result.stdout)).toMatchObject({
      frameworkVersion: '1.42.1',
      summary: { fileCount: 1, diagnosticCount: 0 },
    });
  });

  it('lists unconditional skips without a reason while keeping platform guards in the broader search', async () => {
    const root = project({
      'tests/markets.test.ts': `import { describe, it } from 'vitest';
it.skip('submits a market order', () => {});
describe.skipIf(process.platform === 'win32')('US desk', () => {
  it('opens the session', () => {});
});
it('confirms the trade', () => {});`,
    });
    const filters = ['tests/*.test.ts', '--framework', 'vitest', '--without-reason', '--fields', 'title'];
    const broad = await cli(filters, root);
    expect(JSON.parse(broad.stdout)).toMatchObject({
      tests: [{ title: 'submits a market order' }, { title: 'opens the session' }],
    });
    const narrow = await cli([...filters, '--unconditional'], root);
    expect(narrow).toMatchObject({ code: 0, stderr: '' });
    expect(JSON.parse(narrow.stdout)).toMatchObject({ tests: [{ title: 'submits a market order' }] });
  });

  it('keeps the tests that pass every filter and writes the picked keys as JSON Lines', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/orders.spec.ts': `import { test } from '@playwright/test';
test.describe('orders', () => {
  test('fills a market order', { tag: '@smoke' }, async () => {});
  test.skip('fills a stop order', async () => {});
  test.fixme('fills a trailing stop order', async () => {});
  test('fills a stop limit order', async () => {
    test.skip(true, 'The exchange simulator has no stop limits');
  });
});
`,
    });
    const filters = ['--state', 'skip', '--state', 'fixme', '--grep', 'STOP', '--without-reason'];
    const result = await cli(
      ['tests/*.spec.ts', '--framework', 'playwright', ...filters, '--fields', 'fullName, state', '--format', 'jsonl'],
      root,
    );
    expect(result).toMatchObject({ code: 0, stderr: '' });
    const lines = result.stdout
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => line.type)).toEqual(['inventory', 'file', 'suite', 'test', 'test', 'summary']);
    const tests = lines.filter((line) => line.type === 'test');
    expect(tests.map((test) => Object.keys(test))).toEqual([
      ['type', 'id', 'fullName', 'state'],
      ['type', 'id', 'fullName', 'state'],
    ]);
    expect(tests.map((test) => [test.fullName, test.state])).toEqual([
      ['orders > fills a stop order', 'skip'],
      ['orders > fills a trailing stop order', 'fixme'],
    ]);
    expect(lines[5]).toMatchObject({ testCount: 2, skipCount: 1, fixmeCount: 1 });
  });

  it.each([
    [['--tag', '@smoke'], ['orders > fills a market order']],
    [['--only'], []],
  ])('filters with %j and writes JSON that matches the schema', async (flags, fullNames) => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/orders.spec.ts': `import { test } from '@playwright/test';
test.describe('orders', () => {
  test('fills a market order', { tag: '@smoke' }, async () => {});
  test('fills a limit order', async () => {});
});
`,
    });
    const result = await cli(['tests/*.spec.ts', '--framework', 'playwright', ...flags], root);
    const inventory = JSON.parse(result.stdout) as Inventory;
    expectValidInventory(inventory);
    expect(inventory.tests.map((test) => test.fullName)).toEqual(fullNames);
  });

  it('prints help and the version', async () => {
    expect(await cli(['--help'], '.')).toEqual({ code: 0, stdout: HELP, stderr: '' });
    expect(await cli(['-v'], '.')).toEqual({ code: 0, stdout: `${toolVersion}\n`, stderr: '' });
  });

  it.each([
    [
      ['tests', '--framework', 'ava'],
      '--framework must be "playwright", "vitest", "jest", "mocha", "jasmine", "cypress", "webdriverio", "node" or "bun".',
    ],
    [['tests', '--framework', 'vitest', '--comments', 'some'], '--comments must be "all", "non-active" or "none".'],
    [
      ['tests', '--framework', 'vitest', '--framework-version', 'next'],
      '--framework-version must be a version such as "1.63.0".',
    ],
    [
      ['tests', '--framework', 'vitest', '--root', 'missing'],
      /^--root must be a directory, and .*missing is not one\.$/,
    ],
    [['tests', '--framework', 'vitest', '--format', 'xml'], '--format must be json, jsonl, commands or sarif.'],
    [
      ['tests', '--framework', 'vitest', '--format', 'commands', '--pretty'],
      '--pretty indents JSON, so it does not go with --format commands.',
    ],
    [
      ['tests', '--framework', 'vitest', '--format', 'commands', '--fields', 'fullName'],
      '--fields picks keys of the JSON records, so it does not go with --format commands.',
    ],
    [
      ['tests', '--framework', 'vitest', '--format', 'jsonl', '--pretty'],
      '--pretty indents JSON, so it does not go with --format jsonl.',
    ],
    [
      ['tests', '--framework', 'vitest', '--root', 'missing', '--state', 'skipped'],
      '--state can only hold "active", "skip", "fixme", "todo", "expectedToFail", "notLoaded"; got "skipped".',
    ],
    [['tests', '--framework', 'vitest', '--tag', ''], '--tag can only hold non-empty strings; got "".'],
    [
      ['tests', '--framework', 'vitest', '--grep', 'fills (a'],
      '--grep must be a regular expression: Invalid regular expression: /fills (a/i: Unterminated group.',
    ],
    [
      ['tests', '--framework', 'vitest', '--fields', 'fullName,owner'],
      '--fields can only hold keys of a test record, such as "fullName"; got "owner".',
    ],
    [['tests', '--framework', 'vitest', '--retries', '2'], "Unknown option '--retries'"],
    [['tests', '--framework'], "Option '--framework <value>' argument missing"],
  ])('exits with 2 and explains invalid arguments: %j', async (argv, message) => {
    const result = await cli(argv, process.cwd());
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
    const [first, second] = result.stderr.split('\n');
    expect(first.replace(/^test-inventory: /, '')).toMatch(message);
    expect(second).toBe('Run test-inventory --help for usage.');
  });

  it('exits with 2 when the output file cannot be written', async () => {
    const root = project({ 'tests/orders.spec.ts': SPEC });
    const result = await cli(['tests/*.spec.ts', '--framework', 'playwright', '-o', 'missing/inventory.json'], root);
    expect(result.code).toBe(2);
    expect(result.stderr).toBe('test-inventory: could not write missing/inventory.json: it does not exist (ENOENT).\n');
  });
});

describe('run without globs', () => {
  it('scans the files the configs run', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'playwright.config.ts': "export default { testDir: './e2e' };\n",
      'e2e/orders.spec.ts': SPEC,
    });
    const result = await cli(['--framework', 'playwright'], root);
    expect((JSON.parse(result.stdout) as Inventory).files.map((file) => file.relativeFilePath)).toEqual([
      'e2e/orders.spec.ts',
    ]);
  });
});

describe('the built binary', () => {
  const bin = path.resolve(import.meta.dirname, '../dist/bin.js');
  const exec = promisify(execFile);

  it('starts with a shebang and runs a scan', async () => {
    expect(readFileSync(bin, 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true);
    const root = project({ 'package.json': PLAYWRIGHT_PACKAGE, 'tests/orders.spec.ts': SPEC });
    const { stdout } = await exec(process.execPath, [bin, 'tests/*.spec.ts', '--framework', 'playwright'], {
      cwd: root,
    });
    expect(JSON.parse(stdout)).toMatchObject({ tool: { name: 'test-inventory', version: toolVersion } });
  });

  it('sets exit code 2 for invalid arguments', async () => {
    await expect(exec(process.execPath, [bin, 'tests/*.spec.ts', '--framework', 'ava'])).rejects.toMatchObject({
      code: 2,
      stderr:
        'test-inventory: --framework must be "playwright", "vitest", "jest", "mocha", "jasmine", "cypress", "webdriverio", "node" or "bun".\nRun test-inventory --help for usage.\n',
    });
  });

  it('finds the test files from the configs without globs', async () => {
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'playwright.config.ts': "export default { testDir: './e2e' };\n",
      'e2e/orders.spec.ts':
        "import { test } from '@playwright/test';\ntest('places a market order', async () => {});\n",
      'tests/helpers.spec.ts': "import { test } from '@playwright/test';\ntest('formats a price', async () => {});\n",
    });
    const { stdout } = await exec(process.execPath, [bin, '--framework', 'playwright'], { cwd: root });
    expect((JSON.parse(stdout) as Inventory).tests.map((test) => test.fullName)).toEqual(['places a market order']);
  });

  // Nested this deep, oxc-parser overflows the native stack and the process dies with SIGSEGV, past any catch.
  it('reports a file nested too deeply to parse and still scans the other files', async () => {
    const levels = 10_000;
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'tests/order-book.spec.ts': `import { test } from '@playwright/test';\nconst depth = ${'['.repeat(levels)}101.5${']'.repeat(levels)};\ntest('reads every price level', async () => {});\n`,
      'tests/orders.spec.ts': SPEC,
    });
    const { stdout } = await exec(process.execPath, [bin, 'tests/*.spec.ts', '--framework', 'playwright'], {
      cwd: root,
      maxBuffer: 16 * 1024 * 1024,
    });
    const inventory = JSON.parse(stdout) as Inventory;
    expect(inventory.tests.map((test) => test.fullName)).toEqual(['orders > fills']);
    expect(inventory.diagnostics).toMatchObject([
      {
        code: 'parse-error',
        relativeFilePath: 'tests/order-book.spec.ts',
        message: 'The file could not be parsed: Brackets are nested more than 500 deep, too deep to parse safely',
        lineStart: 2,
        columnStart: 515,
      },
    ]);
  });
});

describe('run with a slow reader', () => {
  it('waits for the output stream to drain', async () => {
    const root = project({
      'tests/orders.spec.ts': `import { test } from '@playwright/test';\n${Array.from({ length: 200 }, (_, index) => `test('quotes symbol ${index}', async () => {});`).join('\n')}\n`,
    });
    const stdout = new PassThrough({ highWaterMark: 16 });
    const chunks: string[] = [];
    let drains = 0;
    stdout.on('drain', () => drains++);
    stdout.on('data', (chunk: Buffer) => {
      stdout.pause();
      chunks.push(chunk.toString());
      setTimeout(() => stdout.resume(), 1);
    });
    const code = await run(['tests/*.spec.ts', '--framework', 'playwright', '--framework-version', '1.63.0'], {
      stdout,
      stderr: new PassThrough(),
      cwd: root,
    });
    expect(code).toBe(0);
    expect(drains).toBeGreaterThan(0);
    expect(JSON.parse(chunks.join(''))).toMatchObject({ summary: { testCount: 200 } });
  });
});

describe('--related', () => {
  const files = {
    'web/package.json': PLAYWRIGHT_PACKAGE,
    'web/pages/order-ticket.ts': 'export class OrderTicket {}\n',
    'web/tests/orders.spec.ts': `import { test } from '@playwright/test';
import { OrderTicket } from '../pages/order-ticket';
test('opens the order ticket', async () => {
  new OrderTicket();
});
`,
    'web/tests/quotes.spec.ts': "import { test } from '@playwright/test';\ntest('quotes AAPL', async () => {});\n",
  };

  it('keeps the tests a changed file can affect, with paths from the current folder', async () => {
    const root = project(files);
    const result = await cli(
      ['tests/*.spec.ts', '--framework', 'playwright', '--root', 'web', '--related', 'web/pages/order-ticket.ts'],
      root,
    );
    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as Inventory).tests.map((test) => test.title)).toEqual([
      'opens the order ticket',
    ]);
  });

  it('prints the command that runs the tests a changed file can affect, with a caveat as a shell comment', async () => {
    const web = await cli(
      [
        'tests/*.spec.ts',
        '--framework',
        'playwright',
        '--root',
        'web',
        '--related',
        'web/pages/order-ticket.ts',
        '--format',
        'commands',
      ],
      project(files),
    );
    expect(web).toEqual({ code: 0, stdout: 'npx playwright test tests/orders.spec.ts\n', stderr: '' });
    const gateway = await cli(
      ['--format', 'commands'],
      project({
        'package.json': JSON.stringify({ devDependencies: { mocha: '12.0.3' } }),
        '.mocharc.json': '{ "spec": "test/**/*.spec.js" }\n',
        'test/fills.spec.js': "describe('fills', () => {\n  it('fills a market order', () => {});\n});\n",
      }),
    );
    expect(gateway.stdout).toBe(
      '# Mocha adds the files to the spec of the config, so every spec the config lists runs too.\nnpx mocha --config .mocharc.json test/fills.spec.js\n',
    );
  });

  it('reads the changed files from standard input for -, one per line, as git diff --name-only writes them', async () => {
    const root = project(files);
    const { code, inventory } = await related(
      ['tests/*.spec.ts', '--framework', 'playwright', '--root', 'web', '--related', '-'],
      root,
      'web/tests/quotes.spec.ts\n\nREADME.md\n',
    );
    expect(code).toBe(0);
    expect(inventory.tests.map((test) => test.title)).toEqual(['quotes AAPL']);
  });
});
