import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_HOOK_FAIL_ON, initHooks } from '../src/index.ts';
import { commitsWithoutHooks } from '../src/no-verify.ts';
import { toolVersion } from '../src/version.ts';
import { commit, git, repository, runCli, write } from './git.ts';
import { project } from './project.ts';

/** Each test runs git and scans several times, which takes long on a busy computer. */
const SLOW = { timeout: 30_000 };
const RUN = `npx --yes test-inventory@${toolVersion.split('.').slice(0, 2).join('.')} hook`;
const OLD = 'npx test-inventory diff --git HEAD --all --format markdown --fail-on';
const SPEC = 'tests/orders.test.ts';
const TESTS = `import { expect, test } from 'vitest';
import { fillOrder } from '../src/orders';
test('fills a limit order', () => {
  expect(fillOrder(190).price).toBe(190);
  expect(fillOrder(190).status).toBe('filled');
});
test('rejects a negative limit', () => {
  expect(() => fillOrder(-1)).toThrow('limit');
});
`;
const FILES = {
  [SPEC]: TESTS,
  'src/orders.ts': "export const fillOrder = (price: number) => ({ price, status: 'filled' });\n",
  'package.json': JSON.stringify({ name: 'trading-web', devDependencies: { vitest: '5.1.1' } }),
  'vitest.config.ts': "export default { test: { include: ['tests/**/*.test.ts'] } };\n",
};
const LESS = TESTS.replace("  expect(fillOrder(190).status).toBe('filled');\n", '');
const SKIPPED = TESTS.replace("test('fills", "test.skip('fills");

afterEach(() => {
  vi.unstubAllEnvs();
});

async function hook(agent: string, root: string, event: string, more: object = {}, env?: Record<string, string>) {
  const input = JSON.stringify({ session_id: 'desk-1', hook_event_name: event, ...more });
  const { code, stdout, stderr } = await runCli(['hook', agent], root, { input, env });
  expect(stderr).toBe('');
  expect(code).toBe(0);
  return stdout === '' ? null : (JSON.parse(stdout) as Record<string, string>);
}

function read(root: string, file: string): { version?: number; env?: object; hooks: Record<string, unknown[]> } {
  return JSON.parse(readFileSync(path.join(root, file), 'utf8')) as ReturnType<typeof read>;
}

/** The hook Claude Code runs before a git command. */
const claudeGuard = (command: string) => ({
  matcher: 'Bash',
  hooks: [{ type: 'command', if: 'Bash(git *)', command, timeout: 120 }],
});

describe('hook claude', SLOW, () => {
  it('sends each change since the session started back once, committed or not', async () => {
    const root = repository(FILES);
    write(root, { 'notes.txt': 'Not committed yet', 'tests/new.test.ts': "import { test } from 'vitest';\n" });
    const objects = git(root, 'count-objects');
    expect(await hook('claude', root, 'SessionStart')).toBeNull();
    expect(await hook('claude', root, 'Stop')).toBeNull();
    write(root, { 'README.md': 'How orders are filled' });
    expect(await hook('claude', root, 'Stop')).toBeNull();
    expect(git(root, 'count-objects')).toBe(objects);
    expect(git(root, 'status', '--short').split('\n')).toHaveLength(3);

    write(root, { [SPEC]: LESS });
    commit(root);
    const answer = await hook('claude', root, 'Stop');
    expect(answer?.decision).toBe('block');
    expect(answer?.reason).toContain(
      '- [assertions-weakened] tests/orders.test.ts:3 "fills a limit order": The test checks less than before (lost toBe).',
    );
    expect(await hook('claude', root, 'Stop', { stop_hook_active: true })).toBeNull();
    write(root, { 'src/orders.ts': 'export const fillOrder = (price: number) => ({ price });\n' });
    expect(await hook('claude', root, 'Stop')).toBeNull();
  });

  it('sends a change that was undone and done again back, and keeps sessions apart', async () => {
    const root = repository(FILES);
    await hook('claude', root, 'SessionStart');
    write(root, { [SPEC]: LESS });
    expect((await hook('claude', root, 'Stop'))?.decision).toBe('block');
    write(root, { [SPEC]: TESTS });
    expect(await hook('claude', root, 'Stop')).toBeNull();
    write(root, { [SPEC]: LESS });
    expect((await hook('claude', root, 'Stop'))?.decision).toBe('block');
    // A resumed session keeps its start, and another one has its own.
    expect(await hook('claude', root, 'SessionStart', { source: 'resume' })).toBeNull();
    expect(await hook('claude', root, 'Stop')).toBeNull();
    expect(await hook('claude', root, 'SessionStart', { session_id: 'desk-2' })).toBeNull();
    write(root, { [SPEC]: SKIPPED });
    expect((await hook('claude', root, 'Stop', { session_id: 'desk-2' }))?.reason).toContain('[newly-skipped]');
  });

  it('compares with the last commit when it missed the start of the session', async () => {
    const root = repository(FILES);
    write(root, { [SPEC]: SKIPPED });
    expect((await hook('claude', root, 'Stop'))?.reason).toContain('The test no longer runs (skip).');
    // Run by hand, there is nothing to read.
    for (const options of [{}, { input: '' }, { input: 'null' }, { input: '{}', isTTY: true }]) {
      write(root, { [SPEC]: TESTS });
      expect(await runCli(['hook', 'claude'], root, options)).toEqual({ code: 0, stdout: '', stderr: '' });
      write(root, { [SPEC]: SKIPPED });
      expect((await runCli(['hook', 'claude'], root, options)).stdout).toContain('"decision":"block"');
    }
  });

  it('starts over when the session it kept is damaged, and forgets old ones', async () => {
    const root = repository(FILES);
    await hook('claude', root, 'SessionStart');
    const kept = path.join(root, '.git/test-inventory');
    const [folder] = readdirSync(kept);
    writeFileSync(
      path.join(kept, folder, 'session.json'),
      JSON.stringify({ baseline: '0'.repeat(40), checked: null, reported: [] }),
    );
    write(root, { [SPEC]: SKIPPED });
    expect((await hook('claude', root, 'Stop'))?.decision).toBe('block');
    utimesSync(path.join(kept, folder), new Date('2026-01-05'), new Date('2026-01-05'));
    await hook('claude', root, 'SessionStart', { session_id: 'desk-2' });
    expect(readdirSync(kept)).not.toContain(folder);
  });

  it('works before the first commit, from a sub-package, and in a linked worktree', async () => {
    const empty = project(FILES);
    git(empty, 'init', '-q', '-b', 'main');
    expect(await hook('claude', empty, 'Stop')).toBeNull();
    write(empty, { [SPEC]: LESS });
    expect((await hook('claude', empty, 'Stop'))?.reason).toContain('[assertions-weakened]');

    const root = repository(Object.fromEntries(Object.entries(FILES).map(([name, text]) => [`web/${name}`, text])));
    const web = path.join(root, 'web');
    const env = { CLAUDE_PROJECT_DIR: web };
    expect(await hook('claude', root, 'SessionStart', {}, env)).toBeNull();
    write(web, { [SPEC]: SKIPPED });
    expect((await hook('claude', root, 'Stop', {}, env))?.reason).toContain(' tests/orders.test.ts:3 ');

    git(root, 'worktree', 'add', '-q', path.join(root, '.git/desk'), '-b', 'desk');
    const linked = path.join(root, '.git/desk/web');
    expect(await hook('claude', linked, 'SessionStart')).toBeNull();
    write(linked, { [SPEC]: LESS });
    expect((await hook('claude', linked, 'Stop'))?.reason).toContain('[assertions-weakened]');
  });

  it('names a script or a config without a line', async () => {
    const root = repository({
      ...FILES,
      'package.json': '{"scripts":{"test":"vitest run"},"devDependencies":{"vitest":"5.1.1"}}',
    });
    write(root, { 'package.json': '{"scripts":{"test":"true"},"devDependencies":{"vitest":"5.1.1"}}' });
    expect((await hook('claude', root, 'Stop'))?.reason).toContain(
      '- [guardrails] package.json:1: Replaced test script',
    );
  });

  it('lists an excluded file once, not each of its tests, and at most twenty findings', async () => {
    const root = repository(FILES);
    write(root, { 'vitest.config.ts': "export default { test: { include: ['e2e/**/*.test.ts'] } };\n" });
    const excluded = (await hook('claude', root, 'Stop'))?.reason ?? '';
    expect(excluded.match(/^- /gm)).toHaveLength(1);
    expect(excluded).toContain('- [uncollected] tests/orders.test.ts:1: Test file tests/orders.test.ts still exists');

    const many = Array.from(
      { length: 25 },
      (_, lot) => `test('fills lot ${lot}', () => { expect(fill(${lot})).toBe(1); });`,
    );
    const large = repository({ ...FILES, [SPEC]: `import { expect, test } from 'vitest';\n${many.join('\n')}\n` });
    write(large, { [SPEC]: "import { test } from 'vitest';\n" });
    const reason = (await hook('claude', large, 'Stop'))?.reason ?? '';
    expect(reason.match(/^- \[removed\]/gm)).toHaveLength(20);
    expect(reason).toContain('- ...and 5 more');
  });

  it('leaves out untracked files that are too large to be code, or not there', async () => {
    const root = repository(FILES);
    await hook('claude', root, 'SessionStart');
    write(root, { 'prices.csv': 'AAPL,190\n'.repeat(300_000), 'chart.png': 'image' });
    symlinkSync('nowhere', path.join(root, 'broken-link'));
    expect(await hook('claude', root, 'Stop')).toBeNull();
  });
});

describe('hook cursor and hook gemini', SLOW, () => {
  it('answer in the form each reads', async () => {
    const root = repository(FILES);
    expect(await hook('gemini', root, 'SessionStart')).toEqual({});
    expect(await hook('cursor', root, 'sessionStart')).toEqual({});
    write(root, { [SPEC]: SKIPPED });
    const reason = expect.stringContaining('[newly-skipped]') as string;
    expect(await hook('gemini', root, 'AfterAgent')).toEqual({ decision: 'deny', reason });
    expect(await hook('gemini', root, 'AfterAgent')).toEqual({});
    expect(await hook('cursor', root, 'stop', { status: 'aborted' })).toEqual({});
    const env = { CURSOR_PROJECT_DIR: root };
    expect(await hook('cursor', path.dirname(root), 'stop', { status: 'completed' }, env)).toEqual({
      followup_message: reason,
    });
  });
});

describe('a session whose branch changes', SLOW, () => {
  const kept = (root: string) => {
    const folder = path.join(root, '.git/test-inventory');
    return path.join(folder, readdirSync(folder)[0], 'session.json');
  };

  it.each([
    ['a switch to another branch', (root: string) => git(root, 'switch', '-q', 'release')],
    ['a reset', (root: string) => git(root, 'reset', '-q', '--hard', 'release')],
    ['a rebase', (root: string) => git(root, 'rebase', '-q', '--onto', 'release', 'main~1')],
  ])('does not blame the agent for what %s brings', async (_, move) => {
    const root = repository(FILES);
    git(root, 'switch', '-q', '-c', 'release');
    write(root, { [SPEC]: LESS });
    commit(root);
    git(root, 'switch', '-q', 'main');
    write(root, { 'src/limits.ts': 'export const LIMIT = 100;\n' });
    commit(root);
    expect(await hook('claude', root, 'SessionStart')).toBeNull();
    move(root);
    expect(await hook('claude', root, 'Stop')).toBeNull();
    // What it does from there on counts.
    write(root, { [SPEC]: LESS.replace("test('rejects", "test.skip('rejects") });
    const answer = await hook('claude', root, 'Stop');
    expect(answer?.reason).toContain('[newly-skipped]');
    expect(answer?.reason).not.toContain('[assertions-weakened]');
  });

  it('starts over when a session is resumed on another branch', async () => {
    const root = repository(FILES);
    git(root, 'switch', '-q', '--orphan', 'docs');
    write(root, { 'README.md': 'How orders are filled' });
    commit(root);
    git(root, 'switch', '-q', 'main');
    await hook('claude', root, 'SessionStart');
    git(root, 'switch', '-q', 'docs');
    await hook('claude', root, 'SessionStart', { source: 'resume' });
    expect((JSON.parse(readFileSync(kept(root), 'utf8')) as { head: string }).head).toBe(
      git(root, 'rev-parse', 'HEAD'),
    );
  });

  it('still reports what the agent committed, also by amending the commit it started on', async () => {
    const root = repository(FILES);
    await hook('claude', root, 'SessionStart');
    write(root, { [SPEC]: LESS });
    git(root, 'commit', '-qa', '--amend', '--no-verify', '-m', 'Fill orders');
    expect((await hook('claude', root, 'Stop'))?.reason).toContain('[assertions-weakened]');
  });

  it('keeps a session of 0.20, which has no commit, and one of a repository whose reflog is gone', async () => {
    const root = repository(FILES);
    await hook('claude', root, 'SessionStart');
    const { head, ...old } = JSON.parse(readFileSync(kept(root), 'utf8')) as Record<string, unknown>;
    expect(head).toBe(git(root, 'rev-parse', 'HEAD'));
    writeFileSync(kept(root), JSON.stringify(old));
    write(root, { [SPEC]: LESS });
    expect((await hook('claude', root, 'Stop'))?.reason).toContain('[assertions-weakened]');

    git(root, 'commit', '-qa', '--amend', '--no-verify', '-m', 'Fill orders');
    rmSync(path.join(root, '.git/logs'), { recursive: true });
    expect(await hook('claude', root, 'Stop')).toBeNull();
    git(root, 'switch', '-q', '--orphan', 'empty');
    expect(await hook('claude', root, 'Stop')).toBeNull();
  });
});

describe('a commit that skips the hooks', SLOW, () => {
  const refused = expect.stringContaining('would skip the git hooks') as string;
  const command = 'git commit --no-verify -m "Fill orders"';

  it('is denied in the form each agent reads, before a session is looked at', async () => {
    const root = project({});
    expect(
      await hook('claude', root, 'PreToolUse', { tool_name: 'Bash', tool_input: { command: `cd web && ${command}` } }),
    ).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: refused,
      },
    });
    const shell = { tool_name: 'run_shell_command', tool_input: { command } };
    expect(await hook('gemini', root, 'BeforeTool', shell)).toEqual({ decision: 'deny', reason: refused });
    expect(await hook('cursor', root, 'beforeShellExecution', { command })).toEqual({
      permission: 'deny',
      user_message: refused,
      agent_message: refused,
    });
  });

  it('leaves every other command to the agent and its user', async () => {
    const root = project({});
    const input = { command: 'git commit -m "Fill orders"' };
    expect(await hook('claude', root, 'PreToolUse', { tool_input: input })).toBeNull();
    expect(await hook('gemini', root, 'BeforeTool', { tool_input: input })).toEqual({});
    expect(await hook('cursor', root, 'beforeShellExecution', input)).toEqual({ permission: 'allow' });
    expect(await hook('claude', root, 'PreToolUse', { tool_input: { file_path: 'orders.ts' } })).toBeNull();
  });

  it.each([
    'git commit -n',
    'git commit -anm "Fill orders"',
    'git commit -a -n -m x',
    'git commit -S -n',
    'git commit -u --no-verify',
    'git commit --no-verif -m x',
    "git commit '--no-verify'",
    'git -C web -c user.name=desk --no-pager commit --no-verify',
    '/usr/bin/git commit -n',
    'HUSKY=0 git commit -n',
    'sudo env CI=1 git commit -n',
    'npm test; git commit -n',
    'npm test\ngit commit -n',
    'if npm test; then git commit -n; fi',
    '(git add -A && git commit -n)',
    'echo $(git commit -n)',
    'git commit \\\n  --no-verify',
    'git\\ commit; git commit -n',
    "git commit -n -F - <<'EOF'\nFill orders\nEOF",
  ])('is found in %s', (line) => {
    expect(commitsWithoutHooks(line)).toBe(true);
  });

  it.each([
    'git commit',
    'git commit -m "explain why --no-verify is refused"',
    'git commit -m --no-verify',
    'git commit --message --no-verify',
    'git commit -m "x" -- -n',
    'git commit -mn',
    'git commit -am "say \\"git commit -n\\" is refused; git commit -n"',
    'git commit -uno',
    'git commit --message=-n',
    'git commit --no-verbose',
    'git commit # -n',
    'git push --no-verify',
    'git log -n 5',
    'git',
    'echo git commit -n',
    'grep -n commit README.md',
    'git commit -m "$(cat <<\'EOF\'\nDon\'t say "skip"; git commit -n\nEOF\n)"',
    'cat <<EOF > notes.md\ngit commit -n\nEOF',
    '',
  ])('is not seen in %s', (line) => {
    expect(commitsWithoutHooks(line)).toBe(false);
  });

  it('is what the matcher Cursor is given lets through', () => {
    const root = project({});
    initHooks({ root, targets: ['cursor'] });
    const [{ matcher }] = read(root, '.cursor/hooks.json').hooks.beforeShellExecution as { matcher: string }[];
    const matches = (line: string) => new RegExp(matcher).test(line);
    for (const line of ['git commit -n', 'cd web && git commit -anm x', "git commit \\\n '--no-verify'"]) {
      expect(matches(line), line).toBe(true);
    }
    for (const line of ['git commit -m "Fill orders"', 'git status', 'npm test -- -n']) {
      expect(matches(line), line).toBe(false);
    }
  });
});

describe('the project an agent names in its input', SLOW, () => {
  it('is checked when no variable names it, and the session is told apart by any of its names', async () => {
    const root = repository(FILES);
    const outside = path.dirname(root);
    for (const place of [
      { session_id: 'roots', workspace_roots: [root], cwd: '/' },
      { session_id: 'cwd', cwd: root },
      { session_id: 'no roots', workspace_roots: [], cwd: root },
    ]) {
      write(root, { [SPEC]: TESTS });
      expect(await hook('cursor', outside, 'sessionStart', place)).toEqual({});
      write(root, { [SPEC]: SKIPPED });
      expect((await hook('cursor', outside, 'stop', place))?.followup_message).toContain('[newly-skipped]');
    }
    const camel = { session_id: undefined, sessionId: 'desk-3' };
    write(root, { [SPEC]: TESTS });
    await hook('gemini', root, 'SessionStart', camel);
    write(root, { [SPEC]: LESS });
    await hook('gemini', root, 'SessionStart', { session_id: undefined, sessionId: 'desk-4' });
    expect((await hook('gemini', root, 'AfterAgent', camel))?.reason).toContain('[assertions-weakened]');
    expect(await hook('gemini', root, 'AfterAgent', { session_id: undefined, sessionId: 'desk-4' })).toEqual({});
  });

  it('is told that only the user can allow a weaker test', async () => {
    const root = repository(FILES);
    write(root, { [SPEC]: SKIPPED });
    expect((await hook('claude', root, 'Stop'))?.reason).toMatch(
      /\n\nKeep a change only if the user explicitly asked to remove, skip, or relax that test; otherwise fix the code under test and restore these checks\.$/,
    );
  });

  it('is checked for a config above the project too', async () => {
    const root = repository({
      'vitest.shared.ts': "export default { test: { include: ['tests/**/*.test.ts'] } };\n",
      ...Object.fromEntries(Object.entries(FILES).map(([name, text]) => [`web/${name}`, text])),
      'web/vitest.config.ts': "export { default } from '../vitest.shared';\n",
    });
    const env = { CLAUDE_PROJECT_DIR: path.join(root, 'web') };
    await hook('claude', root, 'SessionStart', {}, env);
    write(root, { 'vitest.shared.ts': "export default { test: { include: ['e2e/**/*.test.ts'] } };\n" });
    expect((await hook('claude', root, 'Stop', {}, env))?.reason).toContain('[uncollected]');
  });
});

describe('hook git', SLOW, () => {
  it('checks what is staged, not the working copy', async () => {
    const root = repository(FILES);
    expect(await runCli(['hook', 'git'], root)).toEqual({ code: 0, stdout: '', stderr: '' });
    write(root, { [SPEC]: SKIPPED });
    git(root, 'add', '-A');
    write(root, { [SPEC]: TESTS });
    const refused = await runCli(['hook', 'git'], root);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('- [newly-skipped] tests/orders.test.ts:3 "fills a limit order"');
    expect(refused.stderr).toContain('\nFix the tests or the code under test before committing.\n');
    expect(refused.stderr).not.toContain('--no-verify');
    expect((await runCli(['hook', 'git', '--fail-on', 'focused'], root)).code).toBe(0);
    git(root, 'reset', '-q', '--hard');

    write(root, { 'README.md': 'How orders are filled' });
    git(root, 'add', '-A');
    write(root, { [SPEC]: SKIPPED });
    expect((await runCli(['hook', 'git'], root)).code).toBe(0);
    write(root, { 'src/orders.ts': 'export const fillOrder = (price: number) => ({ price });\n' });
    git(root, 'add', 'src');
    expect((await runCli(['hook', 'git'], root)).code).toBe(0);
  });

  it('lets the first commit pass, and finds a sub-package from a linked worktree', async () => {
    const empty = project(FILES);
    git(empty, 'init', '-q');
    expect((await runCli(['hook', 'git'], empty)).code).toBe(0);

    const root = repository(Object.fromEntries(Object.entries(FILES).map(([name, text]) => [`web/${name}`, text])));
    const linked = path.join(root, '.git/desk');
    git(root, 'worktree', 'add', '-q', linked, '-b', 'desk');
    write(linked, { [`web/${SPEC}`]: SKIPPED });
    git(linked, 'add', '-A');
    // What git sets for a hook there.
    vi.stubEnv('GIT_DIR', git(linked, 'rev-parse', '--absolute-git-dir'));
    vi.stubEnv('GIT_PREFIX', '');
    const refused = await runCli(['hook', 'git', '--root', 'web'], linked);
    expect(refused.stderr).toContain(' tests/orders.test.ts:3 ');
    expect(refused.code).toBe(1);
    // Set by hand, with the folder it belongs to, it stands.
    vi.stubEnv('GIT_WORK_TREE', linked);
    expect((await runCli(['hook', 'git', '--root', 'web'], linked)).code).toBe(1);
  });
});

describe('mistakes in a hook command', SLOW, () => {
  it('never exit with the code that makes an agent go on, but do stop a commit', async () => {
    const outside = project({});
    for (const [args, code] of [
      [['hook', 'claude'], 1],
      [['hook', 'git'], 2],
      [['hook', 'claude', '--quiet'], 1],
      [['hook', 'git', '--quiet'], 2],
      [['hook', 'claude', 'gemini'], 1],
      [['hook', 'vim'], 2],
      [['hook'], 2],
    ] as const) {
      const failed = await runCli([...args], outside);
      expect(failed.code).toBe(code);
      expect(failed.stderr).toMatch(/^test-inventory hook: /);
    }
    const root = repository(FILES);
    write(root, { [SPEC]: SKIPPED });
    expect((await runCli(['hook', 'claude', '--fail-on', 'flaky'], root)).stderr).toContain('unknown category "flaky"');
    const help = await runCli(['hook', 'claude', '--help'], root);
    expect(help.stdout).toContain('Usage: test-inventory hook');
    expect(help.code).toBe(0);
  });
});

describe('init-hooks', SLOW, () => {
  it('installs a hook for each target, once', async () => {
    const root = repository(FILES);
    const dry = await runCli(['init-hooks', '--target', 'all', '--dry-run'], root);
    expect(dry.stdout).toContain('[dry-run] claude: .claude/settings.json (created)');
    expect(existsSync(path.join(root, '.claude'))).toBe(false);
    expect((await runCli(['init-hooks', '--target', 'all'], root)).stdout).toBe(
      'claude: .claude/settings.json (created)\ncursor: .cursor/hooks.json (created)\ngemini: .gemini/settings.json (created)\ngit: .git/hooks/pre-commit (created)\n',
    );
    const claude = { hooks: [{ type: 'command', command: `${RUN} claude`, timeout: 120 }] };
    expect(read(root, '.claude/settings.json')).toEqual({
      hooks: { SessionStart: [claude], PreToolUse: [claudeGuard(`${RUN} claude`)], Stop: [claude] },
    });
    const cursor = { command: `${RUN} cursor`, timeout: 120 };
    expect(read(root, '.cursor/hooks.json')).toEqual({
      version: 1,
      hooks: {
        sessionStart: [cursor],
        beforeShellExecution: [{ ...cursor, matcher: expect.any(String) as string }],
        stop: [cursor],
      },
    });
    const gemini = {
      hooks: [{ name: 'test-inventory', type: 'command', command: `${RUN} gemini`, timeout: 120_000 }],
    };
    expect(read(root, '.gemini/settings.json')).toEqual({
      hooks: {
        SessionStart: [gemini],
        BeforeTool: [{ matcher: 'run_shell_command', ...gemini }],
        AfterAgent: [gemini],
      },
    });
    const file = path.join(root, '.git/hooks/pre-commit');
    expect(readFileSync(file, 'utf8')).toBe(
      `#!/bin/sh\nset -e\n\n# test-inventory: refuse a commit that weakens the tests\n${RUN} git\n`,
    );
    // Windows has no permission to run a file.
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o111).toBe(0o111);
    expect(initHooks({ root }).files.map(({ target, status }) => [target, status])).toEqual([
      ['claude', 'unchanged'],
      ['cursor', 'unchanged'],
      ['gemini', 'unchanged'],
      ['git', 'unchanged'],
    ]);
  });

  it('replaces the hooks 0.19 installed, which stopped no agent, and keeps every other hook', () => {
    const notify = { type: 'command', command: 'say done' };
    const root = project({
      '.claude/settings.json': JSON.stringify({
        env: { TZ: 'UTC' },
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [notify] }],
          Stop: [
            { matcher: '', hooks: [notify, { type: 'command', command: `${OLD} focused,removed` }] },
            { matcher: '', hooks: [{ type: 'command', command: `${OLD} focused,removed` }] },
            { hooks: [notify] },
            'left as it is',
          ],
        },
      }),
      '.cursor/hooks.json': JSON.stringify({
        version: 2,
        hooks: {
          stop: [
            { command: `${OLD} focused,newly-skipped,assertions-weakened,vacuous,unawaited,uncollected,guardrails` },
          ],
        },
      }),
      '.gemini/settings.json': '',
      '.husky/pre-commit': `npm run lint\n\n# test-inventory diff --git HEAD\n${OLD} focused\nnpm run typecheck\n`,
    });
    expect(initHooks({ root }).files.map(({ relativeFilePath, status }) => [relativeFilePath, status])).toEqual([
      ['.claude/settings.json', 'updated'],
      ['.cursor/hooks.json', 'updated'],
      ['.gemini/settings.json', 'updated'],
      ['.husky/pre-commit', 'updated'],
    ]);
    const claude = { hooks: [{ type: 'command', command: `${RUN} claude --fail-on focused,removed`, timeout: 120 }] };
    expect(read(root, '.claude/settings.json')).toEqual({
      env: { TZ: 'UTC' },
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [notify] }, claudeGuard(`${RUN} claude --fail-on focused,removed`)],
        SessionStart: [claude],
        Stop: [{ matcher: '', hooks: [notify] }, { hooks: [notify] }, 'left as it is', claude],
      },
    });
    const cursor = { command: `${RUN} cursor`, timeout: 120 };
    expect(read(root, '.cursor/hooks.json')).toEqual({
      version: 2,
      hooks: {
        stop: [cursor],
        sessionStart: [cursor],
        beforeShellExecution: [{ ...cursor, matcher: expect.any(String) as string }],
      },
    });
    expect(readFileSync(path.join(root, '.husky/pre-commit'), 'utf8')).toBe(
      `npm run lint\n\n# test-inventory diff --git HEAD\n${RUN} git --fail-on focused\nnpm run typecheck\n`,
    );
  });

  it("runs the project's own version, with the categories asked for", () => {
    const root = repository({ ...FILES, 'package.json': '{"devDependencies":{"test-inventory":"^0.20.0"}}' });
    write(root, { '.git/hooks/pre-commit': 'npm test' });
    chmodSync(path.join(root, '.git/hooks/pre-commit'), 0o644);
    const commands = (failOn: string) => initHooks({ root, failOn, targets: ['git', 'git'] }).files;
    expect(commands('focused, removed')).toEqual([
      {
        target: 'git',
        relativeFilePath: '.git/hooks/pre-commit',
        status: 'updated',
        command: 'npx test-inventory hook git --fail-on focused,removed',
      },
    ]);
    expect(readFileSync(path.join(root, '.git/hooks/pre-commit'), 'utf8')).toBe(
      'npm test\n\n# test-inventory: refuse a commit that weakens the tests\nnpx test-inventory hook git --fail-on focused,removed\n',
    );
    expect(commands(DEFAULT_HOOK_FAIL_ON)[0].command).toBe('npx test-inventory hook git');
  });

  it("finds git's hook folder in worktrees, sub-packages and behind core.hooksPath", async () => {
    const root = realpathSync(repository({ ...FILES, 'web/package.json': '{}' }));
    const linked = path.join(root, '.git/desk');
    git(root, 'worktree', 'add', '-q', linked, '-b', 'desk');
    const inWorktree = await runCli(['init-hooks'], linked);
    expect(inWorktree.stdout).toBe('claude: .claude/settings.json (created)\ngit: ../hooks/pre-commit (created)\n');
    const web = path.join(root, 'web');
    git(root, 'config', 'core.hooksPath', 'tools/hooks');
    expect(initHooks({ root: web, targets: ['git'] }).files).toEqual([
      {
        target: 'git',
        relativeFilePath: '../tools/hooks/pre-commit',
        status: 'created',
        command: `${RUN} git --root "web"`,
      },
    ]);
    mkdirSync(path.join(root, '.husky'));
    expect(initHooks({ root: web, targets: ['git'], dryRun: true }).files[0]).toMatchObject({
      relativeFilePath: '../.husky/pre-commit',
      command: `${RUN} git --root "web"`,
    });
  });

  it('runs the version a manifest above the project installs, within the repository', () => {
    const manifest = '{"devDependencies":{"test-inventory":"^0.20.0"}}';
    const command = (root: string) => initHooks({ root, targets: ['claude'], dryRun: true }).files[0].command;
    const root = repository({ 'package.json': manifest, 'apps/web/package.json': '{ /* the desk */ }' });
    expect(command(path.join(root, 'apps/web'))).toBe('npx test-inventory hook claude');
    const nested = repository({ 'web/README.md': 'The trading desk' });
    write(path.dirname(nested), { [`${path.basename(nested)}/web/package.json`]: '{' });
    expect(command(path.join(nested, 'web'))).toBe(`${RUN} claude`);
    // Outside a repository, the folders above may belong to anything.
    const outside = project({ 'package.json': manifest, 'web/package.json': '{}' });
    expect(command(path.join(outside, 'web'))).toBe(`${RUN} claude`);
    expect(command(outside)).toBe('npx test-inventory hook claude');
  });

  it('changes only the hooks of settings with comments', () => {
    const before = `{
  // Times are in New York.
  "env": { "TZ": "America/New_York", },
  "hooks": {
    /* Read the fills aloud. */
    "Stop": [{ "hooks": [{ "type": "command", "command": "say done" }] }],
  },
}
`;
    const root = project({
      '.claude/settings.json': before,
      '.cursor/hooks.json': '{\n  // No hooks yet\n  "hooks": {},\n}\n',
    });
    const run = () => initHooks({ root, targets: ['claude', 'cursor'] }).files.map(({ status }) => status);
    expect(run()).toEqual(['updated', 'updated']);
    const after = readFileSync(path.join(root, '.claude/settings.json'), 'utf8');
    for (const kept of [
      '// Times are in New York.',
      '"env": { "TZ": "America/New_York", }',
      '/* Read the fills aloud. */',
    ])
      expect(after).toContain(kept);
    const hooks = after.replace(/\/\/.*|\/\*.*\*\//g, '').replace(/,(?=\s*[}\]])/g, '');
    const claude = { hooks: [{ type: 'command', command: `${RUN} claude`, timeout: 120 }] };
    expect((JSON.parse(hooks) as { hooks: object }).hooks).toEqual({
      SessionStart: [claude],
      PreToolUse: [claudeGuard(`${RUN} claude`)],
      Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }, claude],
    });
    const cursor = readFileSync(path.join(root, '.cursor/hooks.json'), 'utf8');
    expect(cursor).toMatch(/^\{\n {2}\/\/ No hooks yet\n {2}"hooks": \{\n {4}"sessionStart": \[/);
    expect(cursor).toContain('"version": 1');
    expect(run()).toEqual(['unchanged', 'unchanged']);
    write(root, { '.claude/settings.json': '// nothing here\n' });
    expect(() => initHooks({ root, targets: ['claude'] })).toThrow('settings.json must hold a JSON object');
  });

  it('checks a commit before a pre-commit script leaves with 0', () => {
    const root = repository(FILES);
    const file = path.join(root, '.git/hooks/pre-commit');
    const install = () => initHooks({ root, targets: ['git'] }).files[0];
    const block = `# test-inventory: refuse a commit that weakens the tests\n${RUN} git || exit 1\n`;
    for (const exit of ['exit 0', 'exit', '  exit 0; # done']) {
      writeFileSync(file, `#!/bin/sh\nnpm run lint\n\n${exit}\n\n`);
      expect(install()).toMatchObject({ status: 'updated', command: `${RUN} git` });
      expect(readFileSync(file, 'utf8')).toBe(`#!/bin/sh\nnpm run lint\n\n${block}\n${exit}\n`);
      expect(install().status).toBe('unchanged');
    }
    writeFileSync(file, `#!/bin/sh\n${RUN} git\nexit 0\n`);
    install();
    expect(readFileSync(file, 'utf8')).toBe(`#!/bin/sh\n${RUN} git || exit 1\nexit 0\n`);
  });

  it('writes nothing when one of the hooks cannot be installed', async () => {
    const root = project({});
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    expect(initHooks({ dryRun: true }).files.map(({ target }) => target)).toEqual(['claude']);
    vi.restoreAllMocks();
    const failed = await runCli(['init-hooks', '--target', 'claude,git'], root);
    expect(failed.code).toBe(2);
    expect(failed.stderr).toContain('the project root is not in a git repository');
    expect(existsSync(path.join(root, '.claude'))).toBe(false);

    write(root, { '.gemini/settings.json': '[]' });
    expect((await runCli(['init-hooks', '--target', 'claude,gemini'], root)).stderr).toContain(
      'settings.json must hold a JSON object',
    );
    expect(existsSync(path.join(root, '.claude'))).toBe(false);
  });

  it('refuses what it does not know', async () => {
    const root = project({});
    expect((await runCli(['init-hooks', '--help'], root)).code).toBe(0);
    expect((await runCli(['init-hooks', '--unknown'], root)).code).toBe(2);
    expect((await runCli(['init-hooks', '--target', 'vim'], root)).stderr).toContain('--target can only hold');
    expect((await runCli(['init-hooks', '--fail-on', 'flaky'], root)).stderr).toContain('unknown category "flaky"');
    expect(() => initHooks({ root: '' })).toThrow(/options\.root/);
    expect(() => initHooks({ root: path.join(root, 'missing') })).toThrow(/options\.root must be a directory/);
    expect(() => initHooks({ root, failOn: '   ' })).toThrow(/options\.failOn/);
    expect(() => initHooks({ root, targets: [] })).toThrow(/options\.targets/);
  });
});
