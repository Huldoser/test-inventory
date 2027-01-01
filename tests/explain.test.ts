import { symlinkSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { explainFile, formatExplanation } from '../src/index.ts';
import { runCli } from './git.ts';
import { project } from './project.ts';

const file = 'tests/orders[usd].test.ts';
const code = "import {test} from 'vitest';test('fills a limit order',()=>{});";
const config = (include: string) =>
  project({ [file]: code, 'vitest.config.ts': `export default { test: {\ninclude: ${include} } }` });
it('explains a literal file path with the rules that selected or excluded it', async () => {
  const root = config("['tests/**/*.test.ts']");
  const result = await explainFile(file, { root });
  expect(result.runners).toMatchObject([
    {
      framework: 'vitest',
      config: 'vitest.config.ts',
      status: 'collected',
      declarations: 1,
      rule: 'test.include = ["tests/**/*.test.ts"]',
    },
  ]);
  const text = (await runCli(['explain', file], root)).stdout;
  expect(text).toBe(formatExplanation(result));
  expect(text).not.toContain(root);
  const withDir = project({
    'playwright.config.ts': "export default {testDir:'tests',testMatch:/orders/}",
    [file]: code,
  });
  expect(formatExplanation(await explainFile(file, { root: withDir }))).toContain('playwright.config.ts');
  const bun = project({ 'bunfig.toml': "[test]\nroot = 'tests'", [file]: code });
  expect(formatExplanation(await explainFile(file, { root: bun }))).toContain('bunfig.toml');
  const jest = project({ 'jest.config.js': "module.exports = { testMatch:['**/*.test.ts'] }", [file]: code });
  expect(formatExplanation(await explainFile(file, { root: jest }))).toContain('jest.config.js');
  const excluded = await runCli(
    ['explain', file, '--format', 'json', '--framework', 'vitest'],
    config("['**/*.spec.ts']"),
  );
  expect(JSON.parse(excluded.stdout)).toMatchObject({ runners: [{ status: 'excluded', declarations: 1 }] });
  const unknown = await explainFile(file, { root: config('getPatterns()') });
  expect(unknown.runners).toMatchObject([{ status: 'unknown', declarations: 1, config: 'vitest.config.ts' }]);
  expect(formatExplanation(unknown)).toContain('Next');
});
it('distinguishes missing, ignored, unreadable and ambiguous files', async () => {
  const root = project({ [file]: code, 'test/broken.js': 'test(', 'test/quotes.js': "require('node:test')" });
  expect((await explainFile('test/broken.js', { root })).runners[0].declarations).toBeNull();
  expect((await explainFile('test/quotes.js', { root, frameworks: ['node', 'jest'] })).runners).toHaveLength(2);
  expect(formatExplanation(await explainFile(file, { root, ignore: ['tests/**'] }))).toContain('ignored');
  expect(formatExplanation(await explainFile('missing.ts'))).toContain('File missing');
  const empty = project({ [file]: code });
  expect(formatExplanation(await explainFile(file, { root: empty }))).toContain('No runner');
  expect((await explainFile(file, { root: empty, frameworks: ['vitest'] })).runners[0].status).toBe('unknown');
  expect((await runCli(['explain', '--help'], root)).stdout).toContain('Usage');
  for (const args of [[], [file, '--format', 'xml'], ['../fees.js'], ['--invalid']])
    expect((await runCli(['explain', ...args], root)).stderr).toContain('explain');
  symlinkSync(path.join(root, file), path.join(empty, 'link.ts'));
  await expect(explainFile('link.ts', { root: empty })).rejects.toThrow('inside');
});
it('identifies node test scripts', async () => {
  const root = project({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'test/orders.js': "const test=require('node:test');test('fills an order',()=>{})",
  });
  expect((await explainFile('test/orders.js', { root })).runners).toMatchObject([
    { config: 'package.json', status: 'collected' },
  ]);
});
