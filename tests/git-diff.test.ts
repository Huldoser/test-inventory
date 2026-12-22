import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../src/cli.ts';
import { diffGit, diffWorkspaceGit, type InventoryDiff, type SarifLog, type WorkspaceDiff } from '../src/index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'ti-git-diff-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  }).trim();
}

function initRepo(dir: string): void {
  git(['init', '-b', 'main'], dir);
}

async function runCli(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const stream = (target: 'stdout' | 'stderr') =>
    new Writable({
      write(chunk, _encoding, cb) {
        if (target === 'stdout') stdout += String(chunk);
        else stderr += String(chunk);
        cb();
      },
    });
  const code = await run(args, { stdout: stream('stdout'), stderr: stream('stderr'), cwd });
  return { code, stdout, stderr };
}

describe('diffGit', { timeout: 30_000 }, () => {
  it('compares a git commit against the working tree and against another commit, skipping symlinks', async () => {
    const dir = makeTempDir();
    initRepo(dir);
    mkdirSync(path.join(dir, 'tests'), { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { vitest: '3.0.0' } }));
    writeFileSync(
      path.join(dir, 'tests/orders.test.ts'),
      `
        import { expect, test } from 'vitest';
        test('submits limit order', () => {
          expect(order.price).toBe(100);
        });
        test('cancels stale order', () => {
          assertOrderCancelled(order);
        });
      `,
    );
    symlinkSync('package.json', path.join(dir, 'linked.json'));
    git(['add', '.'], dir);
    git(['commit', '-m', 'base'], dir);
    const baseSha = git(['rev-parse', 'HEAD'], dir);

    // Modify working tree: weaken first test, skip second, add third.
    writeFileSync(
      path.join(dir, 'tests/orders.test.ts'),
      `
        import { expect, test } from 'vitest';
        test('submits limit order', () => {
          expect(order.price).toBeDefined();
        });
        test.skip('cancels stale order', () => {
          assertOrderCancelled(order);
        });
        test('fills market order', () => {
          assertOrderFilled(order);
        });
      `,
    );

    const workingResult = await diffGit({
      root: dir,
      baseRef: 'main',
      framework: 'vitest',
      patterns: ['tests/*.test.ts'],
      assertionHelpers: ['assertOrderCancelled', 'assertOrderFilled'],
    });
    expect(workingResult.baseCommit).toBe(baseSha);
    expect(workingResult.headCommit).toBeNull();
    expect(workingResult.diff.summary.assertionsWeakened).toBe(1);
    expect(workingResult.diff.summary.newlySkipped).toBe(1);
    expect(workingResult.diff.summary.added).toBe(1);

    // Commit changes and compare two commits explicitly.
    git(['add', 'tests/orders.test.ts'], dir);
    git(['commit', '-m', 'head'], dir);
    const headSha = git(['rev-parse', 'HEAD'], dir);

    const commitResult = await diffGit({
      root: dir,
      baseRef: baseSha,
      headRef: 'HEAD',
      framework: 'vitest',
      patterns: ['tests/*.test.ts'],
      assertionHelpers: ['assertOrderCancelled', 'assertOrderFilled'],
    });
    expect(commitResult.baseCommit).toBe(baseSha);
    expect(commitResult.headCommit).toBe(headSha);
    expect(commitResult.diff.summary.assertionsWeakened).toBe(1);
    expect(commitResult.diff.summary.newlySkipped).toBe(1);
    expect(commitResult.diff.summary.added).toBe(1);
  });

  it('supports subdirectory roots and empty commits', async () => {
    const dir = makeTempDir();
    initRepo(dir);
    git(['commit', '--allow-empty', '-m', 'empty'], dir);
    const emptySha = git(['rev-parse', 'HEAD'], dir);

    const sub = path.join(dir, 'packages', 'web');
    mkdirSync(path.join(sub, 'tests'), { recursive: true });
    writeFileSync(path.join(sub, 'package.json'), JSON.stringify({ devDependencies: { vitest: '3.0.0' } }));
    writeFileSync(
      path.join(sub, 'tests/blotter.test.ts'),
      `import { expect, test } from 'vitest';\ntest('renders blotter rows', () => { expect(rows.length).toBe(3); });\n`,
    );
    git(['add', '.'], dir);
    git(['commit', '-m', 'add web tests'], dir);

    const result = await diffGit({
      root: sub,
      baseRef: emptySha,
      headRef: 'HEAD',
      framework: 'vitest',
      patterns: ['tests/*.test.ts'],
    });
    expect(result.diff.summary.added).toBe(1);
    expect(result.diff.changes[0].after?.relativeFilePath).toBe('tests/blotter.test.ts');
  });

  it('rejects invalid options, non-git folders, unsafe refs, unknown refs and aborted signals', async () => {
    const nonGit = makeTempDir('ti-nongit-');
    await expect(diffGit({ baseRef: 'HEAD', root: nonGit })).rejects.toThrow(/not inside a git repository/);
    await expect(diffGit({ baseRef: 'HEAD', root: '' })).rejects.toThrow(/options\.root must be a non-empty string/);
    await expect(diffGit({ baseRef: 'HEAD', root: path.join(nonGit, 'missing') })).rejects.toThrow(
      /options\.root must be a directory/,
    );
    await expect(diffGit({ baseRef: '--exec=evil', root: nonGit })).rejects.toThrow(
      /options\.baseRef must be a git branch, tag or commit SHA/,
    );
    await expect(diffGit({ baseRef: 'main\n', root: nonGit })).rejects.toThrow(/options\.baseRef/);
    await expect(diffGit({ baseRef: ' main', root: nonGit })).rejects.toThrow(/options\.baseRef/);
    await expect(diffGit({ baseRef: 'HEAD', headRef: '-bad', root: nonGit })).rejects.toThrow(/options\.headRef/);

    const repo = makeTempDir();
    initRepo(repo);
    git(['commit', '--allow-empty', '-m', 'init'], repo);
    await expect(diffGit({ baseRef: 'no-such-branch', root: repo })).rejects.toThrow(/Could not resolve git ref/);

    const controller = new AbortController();
    controller.abort(new Error('cancelled-by-caller'));
    await expect(diffGit({ baseRef: 'HEAD', root: repo, signal: controller.signal })).rejects.toThrow(
      'cancelled-by-caller',
    );

    // Default root (omitted) falls back to process.cwd().
    const prevCwd = process.cwd();
    try {
      process.chdir(repo);
      const res = await diffGit({ baseRef: 'HEAD', framework: 'vitest', patterns: ['tests/*.test.ts'] });
      expect(res.diff.summary.changed).toBe(0);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it('runs via CLI diff --git with json, markdown, sarif and validates CLI errors', async () => {
    const dir = makeTempDir();
    initRepo(dir);
    mkdirSync(path.join(dir, 'tests'), { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { vitest: '3.0.0' } }));
    writeFileSync(
      path.join(dir, 'tests/orders.test.ts'),
      `import { expect, test } from 'vitest';\ntest('fills order', () => { expect(fill).toBe(1); });\n`,
    );
    git(['add', '.'], dir);
    git(['commit', '-m', 'base'], dir);

    writeFileSync(
      path.join(dir, 'tests/orders.test.ts'),
      `import { expect, test } from 'vitest';\ntest.skip('fills order', () => { expect(fill).toBe(1); });\n`,
    );

    const jsonRes = await runCli(
      ['diff', '--git', 'main', '--framework', 'vitest', '--pattern', 'tests/*.test.ts'],
      dir,
    );
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stderr).toBe('');
    expect((JSON.parse(jsonRes.stdout) as InventoryDiff).summary.newlySkipped).toBe(1);

    const mdRes = await runCli(
      ['diff', '--git', 'main', '--framework', 'vitest', '--pattern', 'tests/*.test.ts', '--format', 'markdown'],
      dir,
    );
    expect(mdRes.code).toBe(0);
    expect(mdRes.stdout).toContain('newlySkipped');

    const sarifRes = await runCli(
      ['diff', '--git', 'main', '--framework', 'vitest', '--pattern', 'tests/*.test.ts', '--format', 'sarif'],
      dir,
    );
    expect(sarifRes.code).toBe(0);
    expect((JSON.parse(sarifRes.stdout) as SarifLog).runs[0].results[0].ruleId).toBe(
      'test-inventory/diff-newly-skipped',
    );

    const missingRef = await runCli(['diff', '--git'], dir);
    expect(missingRef.code).toBe(2);
    expect(missingRef.stderr).toContain('pass a base git ref');

    const badRef = await runCli(['diff', '--git', ' main'], dir);
    expect(badRef.code).toBe(2);
    expect(badRef.stderr).toContain('--git must be a git branch, tag or commit SHA');

    const unknownRef = await runCli(['diff', '--git', 'does-not-exist'], dir);
    expect(unknownRef.code).toBe(2);
    expect(unknownRef.stderr).toContain('Could not resolve git ref');

    const scanWithoutGit = await runCli(['diff', 'a.json', 'b.json', '--framework', 'vitest'], dir);
    expect(scanWithoutGit.code).toBe(2);
    expect(scanWithoutGit.stderr).toContain('require --git');
  });

  it('supports diffWorkspaceGit and CLI --all for git and saved workspace JSON diffs', async () => {
    const dir = makeTempDir();
    initRepo(dir);
    mkdirSync(path.join(dir, 'tests'), { recursive: true });
    mkdirSync(path.join(dir, 'e2e'), { recursive: true });
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ devDependencies: { vitest: '3.0.0', '@playwright/test': '1.65.0' } }),
    );
    writeFileSync(
      path.join(dir, 'vitest.config.ts'),
      "export default { test: { include: ['tests/**/*.test.ts'] } };\n",
    );
    writeFileSync(path.join(dir, 'playwright.config.ts'), "export default { testDir: './e2e' };\n");
    writeFileSync(
      path.join(dir, 'tests/orders.test.ts'),
      "import { expect, test } from 'vitest';\ntest('prices limit order', () => { expect(price).toBe(100); });\n",
    );
    writeFileSync(
      path.join(dir, 'e2e/ticket.spec.ts'),
      "import { expect, test } from '@playwright/test';\ntest('submits order ticket', async ({ page }) => { await expect(page).toHaveTitle('Orders'); });\n",
    );
    git(['add', '.'], dir);
    git(['commit', '-m', 'base'], dir);
    const baseSha = git(['rev-parse', 'HEAD'], dir);

    writeFileSync(
      path.join(dir, 'tests/orders.test.ts'),
      "import { expect, test } from 'vitest';\ntest.skip('prices limit order', () => { expect(price).toBe(100); });\n",
    );
    writeFileSync(
      path.join(dir, 'e2e/ticket.spec.ts'),
      "import { expect, test } from '@playwright/test';\ntest('submits order ticket', async ({ page }) => { await expect(page).toHaveTitle('Orders'); });\ntest('cancels order ticket', async ({ page }) => { await expect(page).toHaveTitle('Orders'); });\n",
    );

    const working = await diffWorkspaceGit({ root: dir, baseRef: 'main' });
    expect(working.baseCommit).toBe(baseSha);
    expect(working.headCommit).toBeNull();
    expect(working.diff.frameworks).toEqual(['playwright', 'vitest']);
    expect(working.diff.summary.added).toBe(1);
    expect(working.diff.summary.newlySkipped).toBe(1);

    const cliGitJson = await runCli(['diff', '--git', 'main', '--all'], dir);
    expect(cliGitJson.code).toBe(0);
    expect((JSON.parse(cliGitJson.stdout) as WorkspaceDiff).summary.newlySkipped).toBe(1);

    const cliGitMd = await runCli(['diff', '--git', 'main', '--all', '--format', 'markdown'], dir);
    expect(cliGitMd.code).toBe(0);
    expect(cliGitMd.stdout).toContain('## playwright');
    expect(cliGitMd.stdout).toContain('## vitest');

    const cliGitSarif = await runCli(['diff', '--git', 'main', '--all', '--format', 'sarif'], dir);
    expect(cliGitSarif.code).toBe(0);
    expect((JSON.parse(cliGitSarif.stdout) as SarifLog).runs[0].results.map((r) => r.ruleId)).toContain(
      'test-inventory/diff-newly-skipped',
    );

    git(['add', '.'], dir);
    git(['commit', '-m', 'head'], dir);
    const headSha = git(['rev-parse', 'HEAD'], dir);
    const committed = await diffWorkspaceGit({ root: dir, baseRef: baseSha, headRef: 'HEAD' });
    expect(committed.headCommit).toBe(headSha);
    expect(committed.diff.summary.added).toBe(1);

    // Saved workspace JSON diff via CLI, plus mismatched kind rejection and flag conflicts.
    const ws1 = await runCli(['--all', '-o', 'ws1.json'], dir);
    expect(ws1.code).toBe(0);
    const single = await runCli(['--framework', 'vitest', '-o', 'single.json'], dir);
    expect(single.code).toBe(0);
    const wsDiff = await runCli(['diff', 'ws1.json', 'ws1.json'], dir);
    expect(wsDiff.code).toBe(0);
    expect((JSON.parse(wsDiff.stdout) as WorkspaceDiff).summary.unchanged).toBe(3);

    const mismatch = await runCli(['diff', 'ws1.json', 'single.json'], dir);
    expect(mismatch.code).toBe(2);
    expect(mismatch.stderr).toContain('both files must be the same kind');

    const conflictFramework = await runCli(['diff', '--git', 'main', '--all', '--framework', 'vitest'], dir);
    expect(conflictFramework.code).toBe(2);
    expect(conflictFramework.stderr).toContain('does not go with --framework');

    const conflictVersion = await runCli(['diff', '--git', 'main', '--all', '--framework-version', '3.0.0'], dir);
    expect(conflictVersion.code).toBe(2);
    expect(conflictVersion.stderr).toContain('does not go with --framework-version');

    const allWithoutGit = await runCli(['diff', '--all', 'ws1.json', 'ws1.json'], dir);
    expect(allWithoutGit.code).toBe(2);
    expect(allWithoutGit.stderr).toContain('require --git');
  });
});
