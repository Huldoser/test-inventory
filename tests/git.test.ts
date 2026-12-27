import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { gitIgnoredGlobs, ignoredGlobs } from '../src/git.ts';
import { diffGit } from '../src/index.ts';
import { commit, git, repository, write } from './git.ts';
import { project } from './project.ts';

const SLOW = { timeout: 30_000 };
const TEST =
  "import { expect, test } from 'vitest';\ntest('fills a limit order', () => { expect(fill()).toBe(1); });\n";
const PACKAGE = JSON.stringify({ devDependencies: { vitest: '5.1.1' } });
const CONFIG = "export default { test: { include: ['**/*.test.ts'] } };\n";

describe('the files .gitignore leaves out', SLOW, () => {
  it('are listed as folders, with the characters of a glob escaped', () => {
    const listed = ['node_modules/', 'app/(desk)/[symbol]/dist/', 'src/a b{1}.log', './', ''].join('\0');
    expect(ignoredGlobs(listed, 'linux')).toEqual([
      'node_modules/**',
      String.raw`app/\(desk\)/\[symbol\]/dist/**`,
      String.raw`src/a b\{1\}.log`,
    ]);
    // There, a backslash separates folders.
    expect(ignoredGlobs(listed, 'win32')).toEqual(['node_modules/**', 'app/?desk?/?symbol?/dist/**', 'src/a b?1?.log']);
  });

  it('are none in a folder that is ignored itself, or outside a repository', () => {
    const root = repository({ '.gitignore': 'build/\nnode_modules/\n' });
    const modules = Object.fromEntries(Array.from({ length: 50 }, (_, at) => [`node_modules/feed/${at}.js`, '']));
    write(root, { ...modules, 'build/desk/orders.test.ts': TEST });
    expect(gitIgnoredGlobs(root)).toEqual(['build/**', 'node_modules/**']);
    expect(gitIgnoredGlobs(path.join(root, 'build/desk'))).toEqual([]);
    expect(gitIgnoredGlobs(project({}))).toEqual([]);
  });

  it('are left out of the working copy, and nothing beside them is', async () => {
    const root = repository({
      'package.json': PACKAGE,
      'vitest.config.ts': CONFIG,
      '.gitignore': '(generated)/\n',
      'src/orders.test.ts': TEST,
    });
    write(root, { 'src/(generated)/fees.test.ts': TEST, 'src/generated/quotes.test.ts': TEST });
    const { diff } = await diffGit({ baseRef: 'HEAD', root, framework: 'vitest' });
    expect(diff.changes.map((change) => change.after?.relativeFilePath)).toEqual(['src/generated/quotes.test.ts']);
  });

  it('can be compared in a folder that is ignored but has files in git', async () => {
    const root = repository({ '.gitignore': 'build/\n', 'README.md': 'The trading desk' });
    write(root, {
      'build/desk/package.json': PACKAGE,
      'build/desk/vitest.config.ts': CONFIG,
      'build/desk/orders.test.ts': TEST,
    });
    git(root, 'add', '-f', 'build');
    commit(root);
    write(root, { 'build/desk/orders.test.ts': TEST.replace('test(', 'test.skip(') });
    const { diff } = await diffGit({ baseRef: 'HEAD', root: path.join(root, 'build/desk'), framework: 'vitest' });
    expect(diff.changes.map((change) => change.kinds)).toEqual([expect.arrayContaining(['newlySkipped'])]);

    write(root, {
      '.gitignore': 'build/\nout/\n',
      'out/desk/vitest.config.ts': CONFIG,
      'out/desk/orders.test.ts': TEST,
    });
    const { signal } = new AbortController();
    for (const options of [{}, { signal }]) {
      const out = { baseRef: 'HEAD', root: path.join(root, 'out/desk'), framework: 'vitest', ...options } as const;
      expect((await diffGit(out)).diff.summary.added).toBe(1);
    }
  });
});

describe('a revision written out to compare', SLOW, () => {
  it('sees the packages each workspace package has installed, four folders deep', async () => {
    // The aliases of an import are in a package that only node_modules has.
    const packages = ['web', 'apps/desk/web/ui', 'libs/desk/web/ui/lib'];
    const root = repository({
      '.gitignore': 'node_modules\n',
      ...Object.fromEntries(
        packages.flatMap((folder) => [
          [`${folder}/package.json`, PACKAGE],
          [`${folder}/vitest.config.ts`, CONFIG],
          [`${folder}/tsconfig.json`, '{"extends":"@desk/tsconfig/tsconfig.json"}'],
          [`${folder}/src/orders.ts`, 'export const fill = () => 1;\n'],
          [`${folder}/orders.test.ts`, `import { fill } from '@code/orders';\n${TEST}`],
        ]),
      ),
    });
    for (const folder of packages) {
      write(root, {
        [`${folder}/node_modules/@desk/tsconfig/tsconfig.json`]:
          '{"compilerOptions":{"paths":{"@code/*":["../../../src/*"]}}}',
      });
    }
    const changesIn = async (folder: string) =>
      (await diffGit({ baseRef: 'HEAD', root: path.join(root, folder), framework: 'vitest' })).diff.changes;
    expect(await changesIn('web')).toEqual([]);
    expect(await changesIn('apps/desk/web/ui')).toEqual([]);
    expect(await changesIn('libs/desk/web/ui/lib')).toHaveLength(1);
  });

  it('holds every file, however many are written at once', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 300 }, (_, at) => [
        `src/lots/${at % 7}/lot-${at}.test.ts`,
        `// ${'x'.repeat(at * 40)}\n${TEST}`,
      ]),
    );
    const root = repository({ 'package.json': PACKAGE, 'vitest.config.ts': CONFIG, ...files });
    const { diff } = await diffGit({ baseRef: 'HEAD', root, framework: 'vitest' });
    expect(diff.summary.unchanged).toBe(300);
    expect(diff.changes).toEqual([]);
  });

  it('stops git when a file cannot be written', async () => {
    const root = repository({ 'package.json': PACKAGE, 'src/orders.test.ts': TEST });
    const blob = git(root, 'hash-object', 'package.json');
    // Enough files after it that git is still writing.
    write(root, Object.fromEntries(Array.from({ length: 200 }, (_, at) => [`src/lots/${at}.ts`, 'x'.repeat(5000)])));
    commit(root);
    // A name that is a file and a folder at once, which a tree can hold and a disk can't.
    const entries = `100644 blob ${blob}\tsrc\n040000 tree ${git(root, 'rev-parse', 'HEAD:src')}\tsrc\n`;
    const tree = execFileSync('git', ['mktree'], { cwd: root, input: entries, encoding: 'utf8' }).trim();
    const broken = git(root, 'commit-tree', '-m', 'Break the desk', tree);
    await expect(diffGit({ baseRef: broken, root, framework: 'vitest' })).rejects.toThrow(/EEXIST|ENOTDIR|EISDIR/);
  });
});
