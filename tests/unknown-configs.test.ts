import { describe, expect, it } from 'vitest';
import {
  diffFindings,
  evaluateDiffFailOn,
  auditWorkspace,
  diffWorkspaceGit,
  evaluateAuditFailOn,
  formatAuditText,
} from '../src/index.ts';
import { git, repository, runCli, write } from './git.ts';
import { project } from './project.ts';

/** Each test runs git and scans several times, which takes long on a busy computer. */
const SLOW = { timeout: 30_000 };
const TEST = "import { expect, test } from 'vitest';\ntest('fills an order', () => { expect(fill()).toBe(190); });\n";
const MANIFEST = JSON.stringify({ devDependencies: { vitest: '5.1.1' } });
const READABLE = "export default { test: { include: ['tests/**/*.test.ts'] } };\n";
const COMPUTED = "export default { test: { include: process.env.TEST_FILES.split(',') } };\n";

describe('a config the scan cannot read', SLOW, () => {
  it('leaves it open whether the test files of its package run', async () => {
    const root = project({
      'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }),
      'packages/web/package.json': MANIFEST,
      'packages/web/config/shared.ts': COMPUTED,
      'packages/web/vitest.config.ts': "export { default } from './config/shared';\n",
      'packages/web/tests/orders.test.ts': TEST,
      'packages/web/tests/quotes.test.ts': TEST,
      'packages/api/package.json': MANIFEST,
      'packages/api/vitest.config.ts': READABLE,
      'packages/api/tests/fees.test.ts': TEST,
      'packages/api/src/fees.test.ts': TEST,
    });
    const report = await auditWorkspace({ root });
    expect(report.findings.uncollectedFiles).toEqual([{ relativeFilePath: 'packages/api/src/fees.test.ts' }]);
    expect(report.findings.unknownFiles).toEqual([
      { relativeFilePath: 'packages/web/tests/orders.test.ts' },
      { relativeFilePath: 'packages/web/tests/quotes.test.ts' },
    ]);
    expect(evaluateAuditFailOn(report, 'uncollected')).toEqual(['uncollected']);
    expect(formatAuditText(report, 1)).toContain(
      "Test files the scan can't tell about, as their config could not be read (2):\n  - packages/web/tests/orders.test.ts\n  - ...and 1 more\n",
    );
  });

  it('covers the whole project when it is in the root, but not when it only sets something else', async () => {
    const files = { 'package.json': MANIFEST, 'tests/orders.test.ts': TEST, 'src/fees.test.ts': TEST };
    const unknown = await auditWorkspace({
      root: project({
        ...files,
        'vitest.config.ts': COMPUTED,
        'packages/desk/package.json': MANIFEST,
        'packages/desk/vitest.config.ts': COMPUTED,
        'packages/desk/tests/fills.test.ts': TEST,
      }),
    });
    expect(unknown.findings.uncollectedFiles).toEqual([]);
    expect(unknown.findings.unknownFiles).toHaveLength(3);
    const partly = READABLE.replace('test: {', 'test: { exclude: [process.env.SLOW_TESTS],');
    const known = await auditWorkspace({ root: project({ ...files, 'vitest.config.ts': partly }) });
    expect(known.findings.uncollectedFiles).toEqual([{ relativeFilePath: 'src/fees.test.ts' }]);
    expect(known.findings.unknownFiles).toEqual([]);
  });

  it('reports unresolved selection in separate packages independently', async () => {
    const root = project({
      'packages/web/package.json': MANIFEST,
      'packages/web/vitest.config.ts': COMPUTED,
      'packages/web/tests/orders.test.ts': TEST,
      'packages/desk/package.json': MANIFEST,
      'packages/desk/vitest.config.ts': COMPUTED,
      'packages/desk/tests/quotes.test.ts': TEST,
    });
    expect((await auditWorkspace({ root })).findings.unknownFiles).toHaveLength(2);
  });

  it('warns on uncertain selection and gates it only when requested', async () => {
    const root = repository({ 'package.json': MANIFEST, 'vitest.config.ts': READABLE, 'tests/orders.test.ts': TEST });
    write(root, { 'vitest.config.ts': COMPUTED, 'tests/quotes.test.ts': TEST });
    const { diff } = await diffWorkspaceGit({ root, baseRef: 'HEAD' });
    expect(diffFindings(diff)).toEqual([]);
    expect(diff.summary.removed).toBe(0);
    expect(diff.diffs[0].changes).toEqual([]);
    expect(diff.warnings.join(' ')).toContain('Selection unknown (vitest) for tests/orders.test.ts. vitest.config.ts');
    expect(evaluateDiffFailOn(diff, 'any')).toEqual([]);
    expect(evaluateDiffFailOn(diff, 'any,incomplete')).toEqual(['incomplete']);
    git(root, 'add', '-A');
    const normal = await runCli(['hook', 'git'], root);
    expect(normal.code).toBe(0);
    expect(normal.stderr).toContain('Selection unknown');
    const strict = await runCli(['hook', 'git', '--fail-on', 'incomplete'], root);
    expect(strict.code).toBe(1);
    expect(strict.stderr).toContain('[incomplete]');
    expect((await runCli(['diff', '--staged', '--git', 'HEAD', '--fail-on', 'incomplete'], root)).stderr).toContain(
      '(incomplete)',
    );
    git(root, 'rm', '-q', 'tests/orders.test.ts');
    const deleted = await diffWorkspaceGit({ root, baseRef: 'HEAD' });
    expect(evaluateDiffFailOn(deleted.diff, 'removed')).toEqual(['removed']);
    expect(evaluateDiffFailOn(deleted.diff, 'incomplete')).toEqual(['incomplete']);
  });
  it('groups the consequences of a proven exclusion while preserving gate filters', async () => {
    const root = repository({ 'package.json': MANIFEST, 'vitest.config.ts': READABLE, 'tests/orders.test.ts': TEST });
    write(root, { 'vitest.config.ts': READABLE.replace('.test.', '.spec.') });
    const { diff } = await diffWorkspaceGit({ root, baseRef: 'HEAD' });
    expect(diffFindings(diff)).toMatchObject([{ category: 'uncollected' }]);
    expect(diffFindings(diff)[0].message).toContain('1 test affected');
    expect(evaluateDiffFailOn(diff, 'any')).toEqual(['removed', 'uncollected', 'guardrails']);
  });
});

describe('diff --staged', SLOW, () => {
  it('compares the staged files, and says when a merge has conflicts', async () => {
    const root = repository({ 'package.json': MANIFEST, 'vitest.config.ts': READABLE, 'tests/orders.test.ts': TEST });
    write(root, { 'tests/orders.test.ts': TEST.replace("test('fills", "test.only('fills") });
    git(root, 'add', '-A');
    write(root, { 'tests/orders.test.ts': TEST.replace("test('fills", "test.skip('fills") });
    const args = ['diff', '--git', 'HEAD', '--staged', '--fail-on', 'focused,newly-skipped'];
    expect((await runCli(args, root)).stderr).toContain('(focused)');
    expect((await runCli([...args, '--all'], root)).stderr).toContain('(focused)');
    expect((await runCli(['diff', '--git', 'HEAD', 'HEAD', '--staged'], root)).stderr).toContain(
      '--staged compares with the staged files, so it does not go with',
    );
    expect((await runCli(['diff', 'old.json', 'new.json', '--staged'], root)).stderr).toContain('--staged and scan');

    git(root, 'commit', '-qm', 'Focus on orders');
    git(root, 'checkout', '-q', '-f', '-b', 'quotes', 'HEAD^');
    write(root, { 'tests/orders.test.ts': TEST.replace('190', '191') });
    git(root, 'commit', '-qam', 'Change the price');
    expect(() => git(root, 'merge', 'main')).toThrow();
    expect((await runCli(args, root)).stderr).toContain('Resolve the merge conflicts first.');
  });
});
