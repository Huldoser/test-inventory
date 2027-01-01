import { it, expect } from 'vitest';
import { diffWorkspaceGit, discoverRunners, scanWorkspace } from '../src/index.ts';
import { project } from './project.ts';
import { git, repository, runCli, write } from './git.ts';

it('discovers built-in runners from imports with renamed bindings and requires', async () => {
  const root = project({
    'test/orders.js': "const {test: check}=require('node:test'); check('closes an order',()=>{});",
    'fills_spec.ts': "import {test as verify} from 'bun:test'; verify('records a fill',()=>{});",
    'package.json': '{"devDependencies":{"jest":"30"}}',
    'other.test.js': 'test("closes a position",()=>{})',
  });
  const declared = project({
    'package.json': '{"scripts":{"test":"node --test && bun test"}}',
    'test/orders.js': 'export {}',
  });
  expect(discoverRunners({ root: declared })).toEqual(['node', 'bun']);
  expect(discoverRunners({ root })).toEqual(['jest', 'node', 'bun']);
  expect(discoverRunners({ root, declaredOnly: true })).toEqual(['jest']);
  expect((await scanWorkspace({ root })).inventories.map((inv) => inv.framework)).toEqual(['jest', 'node', 'bun']);
});
it('ignores documentation, types, broken syntax, build output and ignored files', () => {
  const code = "import { test } from 'node:test';";
  const root = project({
    'fixtures/fees.test.ts': code,
    'dist/orders.test.js': code,
    'local/fees.test.ts': code,
    'other.test.ts':
      "import type {TestContext} from 'node:test'; import {type Test} from 'bun:test'; // require('node:test')",
    'test/docs.js': "const docs=`import {test} from 'bun:test'`;require('node:assert');",
    'test/broken.js': code + ' if (',
  });
  expect(discoverRunners({ root, ignore: ['local/**'] })).toEqual([]);
});
it('detects a newly skipped test without a manifest script', async () => {
  const code = "import { test } from 'node:test'; test('closes the position',()=>{});";
  const root = repository({ 'test/orders.js': code });
  write(root, { 'test/orders.js': code.replace('test(', 'test.skip(') });
  git(root, 'add', '-A');
  expect((await runCli(['diff', '--all', '--git', 'HEAD', '--staged', '--fail-on', 'any'], root)).stderr).toContain(
    'newly-skipped',
  );
  git(root, 'rm', '-f', 'test/orders.js');
  const gone = await diffWorkspaceGit({ root, baseRef: 'HEAD' });
  expect(gone.diff.summary.removed).toBe(1);
}, 30000);
