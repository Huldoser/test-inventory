import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseDiffFailOn } from './audit.ts';
import { folders } from './framework-version.ts';
import { editJsonc } from './jsonc-edit.ts';
import { checkFlag, checkObject, invalid, OptionsError, toPosixPath } from './options.ts';
import { parseJsonc } from './resolve.ts';
import { toolVersion } from './version.ts';

/** Agent or git hook target supported by `initHooks()`. */
export type HookTarget = 'claude' | 'cursor' | 'gemini' | 'git';

/** Options for `initHooks()`. */
export interface InitHooksOptions {
  /** Project root where hooks should be configured (default: `process.cwd()`). */
  root?: string;
  /** Explicit hook targets to configure; omit to auto-detect existing agent/git folders (defaulting to `claude` + `git`). */
  targets?: HookTarget[];
  /** Comma-separated `diff --fail-on` categories the hooks look for (default: `DEFAULT_HOOK_FAIL_ON`). */
  failOn?: string;
  /** Preview file changes without writing to disk. */
  dryRun?: boolean;
}

/** Per-file action performed (or planned under `dryRun`) by `initHooks()`. */
export interface HookFileUpdate {
  target: HookTarget;
  relativeFilePath: string;
  status: 'created' | 'updated' | 'unchanged';
  /** The command the hook runs. */
  command: string;
}

/** Result returned by `initHooks()`. */
export interface InitHooksResult {
  files: HookFileUpdate[];
}

const VALID_TARGETS: readonly HookTarget[] = ['claude', 'cursor', 'gemini', 'git'];
/** The `diff --fail-on` categories the hooks look for unless given others. */
export const DEFAULT_HOOK_FAIL_ON =
  'focused,newly-skipped,removed,assertions-weakened,vacuous,unawaited,ineffective,expected-to-fail,retries-raised,uncollected,guardrails';

/** Text only a hook of ours has: this version's, or the plain `diff` that 0.19 installed, which stops no agent. */
const OURS = /test-inventory(?:@[\w.^~-]+)? (?:hook (?:claude|cursor|gemini|git)|diff --git HEAD)\b/;
const OLD_FAIL_ON = 'focused,newly-skipped,assertions-weakened,vacuous,unawaited,uncollected,guardrails';
/** Seconds a hook may take, as a large suite is scanned twice. */
const TIMEOUT = 120;

/** The hook folder git uses for a folder, whatever `core.hooksPath` or a worktree makes of it; null outside git. */
function gitHooksFolder(root: string): { toplevel: string; folder: string } | null {
  try {
    const args = ['rev-parse', '--show-toplevel', '--git-path', 'hooks'];
    const out = execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const [toplevel, folder] = out.trim().split('\n');
    return { toplevel: path.resolve(root, toplevel), folder: path.resolve(root, folder) };
  } catch {
    return null;
  }
}

/** Whether a folder's package.json lists test-inventory. */
function listsTestInventory(folder: string): boolean {
  const manifest = path.join(folder, 'package.json');
  if (!existsSync(manifest)) return false;
  const { dependencies, devDependencies } = (parseJsonc(readFileSync(manifest, 'utf8')) ?? {}) as Record<
    string,
    unknown
  >;
  return [dependencies, devDependencies].some(
    (packages) => typeof packages === 'object' && packages !== null && 'test-inventory' in packages,
  );
}

/** Whether the project installs test-inventory itself, in its own package.json or in one above it in the repository. */
function isInstalled(folder: string): boolean {
  const root = realpathSync.native(folder);
  const git = gitHooksFolder(root);
  const top = git ? realpathSync.native(git.toplevel) : root;
  return folders(root)
    .filter((folder) => !path.relative(top, folder).startsWith('..'))
    .some(listsTestInventory);
}

function detectTargets(root: string): HookTarget[] {
  const detected: HookTarget[] = [];
  if (existsSync(path.join(root, '.claude'))) detected.push('claude');
  if (existsSync(path.join(root, '.cursor'))) detected.push('cursor');
  if (existsSync(path.join(root, '.gemini'))) detected.push('gemini');
  if (existsSync(path.join(root, '.husky')) || gitHooksFolder(root)) detected.push('git');
  if (detected.length === 0) return ['claude'];
  if (!detected.some((target) => target !== 'git')) detected.unshift('claude');
  return detected;
}

function parseTargets(raw: unknown, root: string): HookTarget[] {
  if (raw === undefined) return detectTargets(root);
  if (!Array.isArray(raw) || raw.length === 0) {
    throw invalid('options.targets', 'a non-empty array of hook targets ("claude", "cursor", "gemini", "git")');
  }
  const result: HookTarget[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !VALID_TARGETS.includes(item as HookTarget)) {
      throw new OptionsError(
        `options.targets can only hold ${VALID_TARGETS.map((t) => `"${t}"`).join(', ')}; got ${JSON.stringify(item)}.`,
      );
    }
    if (!result.includes(item as HookTarget)) result.push(item as HookTarget);
  }
  return result;
}

/** An agent's settings, which may have comments, as these agents read them; empty without a file. */
function readSettings(file: string): Record<string, unknown> {
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (text.trim() === '') return {};
  const parsed = parseJsonc(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${path.basename(file)} must hold a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

/** The new text of a settings file. One with comments is changed only where it must be, so that they stay. */
function writeSettings(file: string, before: Record<string, unknown>, after: Record<string, unknown>): string {
  const plain = `${JSON.stringify(after, null, 2)}\n`;
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (text.trim() === '') return plain;
  if (JSON.stringify(before) === JSON.stringify(after)) return text;
  try {
    JSON.parse(text);
    return plain;
  } catch {
    return editJsonc(text, before, after);
  }
}

/** A file to write once every target is known to work, so that a failure leaves no half-installed hooks. */
interface PlannedFile extends HookFileUpdate {
  file: string;
  content: string;
}

function planned(target: HookTarget, root: string, file: string, command: string, content: string): PlannedFile {
  const before = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const status = before === null ? 'created' : before === content ? 'unchanged' : 'updated';
  return { target, relativeFilePath: toPosixPath(path.relative(root, file)), status, command, file, content };
}

/** An event a hook runs on; `only` and `when` narrow it, in the entry and in the hook inside it. */
interface HookEvent {
  name: string;
  only?: { matcher: string };
  when?: { if: string };
}

/**
 * Where each agent keeps its hooks, the events that start a session, come before a shell command and end the agent's
 * turn, and how a hook is written.
 */
const AGENTS: Record<
  Exclude<HookTarget, 'git'>,
  { file: string; events: HookEvent[]; entry: (command: string, event: HookEvent) => object }
> = {
  claude: {
    file: '.claude/settings.json',
    events: [
      { name: 'SessionStart' },
      // Without `if`, npx would start for every shell command.
      { name: 'PreToolUse', only: { matcher: 'Bash' }, when: { if: 'Bash(git *)' } },
      { name: 'Stop' },
    ],
    entry: (command, { only, when }) => ({
      ...only,
      hooks: [{ type: 'command', ...when, command, timeout: TIMEOUT }],
    }),
  },
  cursor: {
    file: '.cursor/hooks.json',
    events: [
      { name: 'sessionStart' },
      {
        name: 'beforeShellExecution',
        only: { matcher: '\\bgit\\b[\\s\\S]*\\bcommit\\b[\\s\\S]*\\s[\'"]?-(?:-no-veri|[a-zA-Z]*n)' },
      },
      { name: 'stop' },
    ],
    entry: (command, { only }) => ({ command, ...only, timeout: TIMEOUT }),
  },
  gemini: {
    file: '.gemini/settings.json',
    events: [
      { name: 'SessionStart' },
      { name: 'BeforeTool', only: { matcher: 'run_shell_command' } },
      { name: 'AfterAgent' },
    ],
    // Gemini CLI counts in milliseconds.
    entry: (command, { only }) => ({
      ...only,
      hooks: [{ name: 'test-inventory', type: 'command', command, timeout: TIMEOUT * 1000 }],
    }),
  },
};

/** Takes our own hooks out of an event's list, leaving every other one as it is. */
function withoutOurs(list: readonly unknown[]): unknown[] {
  return list.flatMap((item) => {
    if (typeof item !== 'object' || item === null) return [item];
    const { command, hooks } = item as { command?: unknown; hooks?: unknown };
    if (typeof command === 'string' && OURS.test(command)) return [];
    if (!Array.isArray(hooks)) return [item];
    const others = withoutOurs(hooks);
    return others.length === hooks.length ? [item] : others.length === 0 ? [] : [{ ...item, hooks: others }];
  });
}

/** The categories a hook installed earlier was given, unless they are 0.19's defaults. */
function customFailOn(installed: string): string | undefined {
  const categories = installed
    .split(/["\n]/)
    .flatMap((text) => (OURS.test(text) ? (/--fail-on (\S+)/.exec(text)?.[1] ?? []) : []))
    .at(0);
  return categories === OLD_FAIL_ON ? undefined : categories;
}

function planAgent(
  target: Exclude<HookTarget, 'git'>,
  root: string,
  commandFor: (target: HookTarget, installed: string) => string,
): PlannedFile {
  const { file: name, events, entry } = AGENTS[target];
  const file = path.join(root, name);
  const settings = readSettings(file);
  const existing = settings.hooks;
  const hooks =
    typeof existing === 'object' && existing !== null && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
  const command = commandFor(target, JSON.stringify(hooks, null, 2));
  for (const event of events) {
    const list = Array.isArray(hooks[event.name]) ? (hooks[event.name] as unknown[]) : [];
    const others = withoutOurs(list);
    const built = entry(command, event);
    const own = JSON.stringify(built);
    // One that is already there keeps its place among the others.
    const alreadyThere = list.length === others.length + 1 && list.some((item) => JSON.stringify(item) === own);
    if (!alreadyThere) hooks[event.name] = [...others, built];
  }
  const version = target === 'cursor' ? { version: 1 } : {};
  return planned(target, root, file, command, writeSettings(file, settings, { ...version, ...settings, hooks }));
}

/** The pre-commit file for a folder, given by its real path, as git gives its own. */
function gitHookFile(root: string): { file: string; subpath: string } {
  const git = gitHooksFolder(root);
  const top = git ? realpathSync.native(git.toplevel) : root;
  const husky = [root, top].map((folder) => path.join(folder, '.husky')).find((folder) => existsSync(folder));
  if (husky) return { file: path.join(husky, 'pre-commit'), subpath: path.relative(path.dirname(husky), root) };
  if (git) return { file: path.join(git.folder, 'pre-commit'), subpath: path.relative(top, root) };
  throw new Error('Cannot configure a git pre-commit hook: the project root is not in a git repository.');
}

function planGit(folder: string, commandFor: (target: HookTarget, installed: string) => string): PlannedFile {
  const root = realpathSync.native(folder);
  const { file, subpath } = gitHookFile(root);
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : null;
  // Git runs its hooks from the repository's top folder.
  const at = subpath === '' ? '' : ` --root ${JSON.stringify(toPosixPath(subpath))}`;
  const command = `${commandFor('git', existing ?? '')}${at}`;
  const lines = (existing ?? '#!/bin/sh\nset -e\n').split('\n');
  const ours = lines.findIndex((line) => !line.trimStart().startsWith('#') && OURS.test(line));
  // A script that ends by leaving with 0 must not get there after a check that failed.
  const leaves = /\n[ \t]*exit(?:[ \t]+0)?[ \t]*;?[ \t]*(?:#.*)?\s*$/.test(existing ?? '');
  const line = leaves ? `${command} || exit 1` : command;
  if (ours !== -1) lines[ours] = line;
  else {
    const dropBlank = () => {
      while (lines.at(-1)?.trim() === '') lines.pop();
    };
    dropBlank();
    const last = leaves ? ['', ...lines.splice(-1)] : [];
    dropBlank();
    lines.push('', '# test-inventory: refuse a commit that weakens the tests', line, ...last, '');
  }
  return planned('git', root, file, command, lines.join('\n'));
}

/**
 * Installs hooks for Claude Code, Cursor and Gemini CLI, and git's `pre-commit`, that run `test-inventory hook`. An
 * agent is sent back once to each change that weakens the tests since its session started, and can't run
 * `git commit --no-verify`; a commit with weakened tests is refused. Hooks an earlier version installed are replaced,
 * and every other hook is kept.
 */
export function initHooks(options: InitHooksOptions = {}): InitHooksResult {
  const checked = checkObject(options, 'options');
  if (checked.root !== undefined && (typeof checked.root !== 'string' || checked.root === '')) {
    throw invalid('options.root', 'a non-empty string');
  }
  const root = path.resolve(checked.root ?? process.cwd());
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw invalid('options.root', `a directory, and ${root} is not one`);
  }
  if (checked.failOn !== undefined && (typeof checked.failOn !== 'string' || checked.failOn.trim() === '')) {
    throw invalid('options.failOn', 'a non-empty comma-separated list of categories');
  }
  const dryRun = checkFlag(checked.dryRun, 'options.dryRun');
  const chosen = checked.failOn?.trim();
  if (chosen !== undefined) parseDiffFailOn(chosen);
  const targets = parseTargets(checked.targets, root);
  const [major, minor] = toolVersion.split('.');
  const run = isInstalled(root) ? 'npx test-inventory' : `npx --yes test-inventory@${major}.${minor}`;
  const commandFor = (target: HookTarget, installed: string) => {
    const failOn = chosen ?? customFailOn(installed);
    const rules =
      failOn === undefined || failOn === DEFAULT_HOOK_FAIL_ON ? '' : ` --fail-on ${failOn.replaceAll(/\s/g, '')}`;
    return `${run} hook ${target}${rules}`;
  };
  const plans = targets.map((target) =>
    target === 'git' ? planGit(root, commandFor) : planAgent(target, root, commandFor),
  );
  for (const { target, status, file, content } of plans) {
    if (dryRun || status === 'unchanged') continue;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    if (target === 'git') chmodSync(file, 0o755);
  }
  return {
    files: plans.map(({ target, relativeFilePath, status, command }) => ({
      target,
      relativeFilePath,
      status,
      command,
    })),
  };
}
