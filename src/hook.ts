import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseDiffFailOn } from './audit.ts';
import { gateFindings, incompleteWarnings, type DiffFinding } from './diff-findings.ts';
import { diffWorkspaceRevisions, locateInGit, runGit, shouldMaterializePath, type Revisions } from './git-diff.ts';
import { gitEnvironment } from './git.ts';
import type { HookTarget } from './hooks.ts';
import { commitsWithoutHooks } from './no-verify.ts';

/** What a hook run answers its agent, or git, with. */
export interface HookAnswer {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface HookRun {
  target: HookTarget;
  root: string;
  /** `--fail-on` categories. */
  failOn: string;
  /** What the agent writes to the hook's standard input; `''` from git. */
  input: string;
}

/** What is kept of an agent's session, in the repository's git folder. */
interface Session {
  /** The tree the session started from. */
  baseline: string;
  /** The tree last compared, whose findings are reported. */
  checked: string | null;
  /** The findings the agent was told about and hasn't undone. */
  reported: string[];
  /** The commit the session started on; null before the first one, and missing from a session 0.20 kept. */
  head?: string | null;
}

/** An untracked file larger than this isn't source code, and isn't kept in the baseline. */
const MAX_UNTRACKED_BYTES = 2 * 1024 * 1024;
/** How long an agent's session is kept, as one can be resumed days later. */
const SESSION_DAYS = 14;
/** How many findings one answer lists, so that a change to a config doesn't fill the agent's context. */
const MAX_LISTED = 20;
/** Files that can't change what the tests are or check. */
const UNRELATED = /(?:\.(?:mdx?|txt|rst|adoc|css|scss|sass|less|svg|po)|(?:^|\/)(?:LICENSE|CODEOWNERS|\.gitignore))$/i;

const NO_VERIFY_REASON =
  'test-inventory: this commit would skip the git hooks that check the tests. Commit without --no-verify (-n), and fix what the hooks report. If the hooks must be skipped, ask the user to run the commit.';

const PASSED: HookAnswer = { stdout: '', stderr: '', exitCode: 0 };
/** Gemini CLI and Cursor read JSON from every run; what Claude Code reads at a session's start goes to the model. */
const nothingFound = (target: HookTarget): HookAnswer => (target === 'claude' ? PASSED : { ...PASSED, stdout: '{}\n' });

const answerWith = (answer: object): HookAnswer => ({ ...PASSED, stdout: `${JSON.stringify(answer)}\n` });

function parseInput(input: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(input);
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    // Run by hand, or by git, it gets nothing it can read, and compares with the last commit.
    return {};
  }
}

/** The shell command an agent is about to run; null for any other event. */
function commandToRun(input: Record<string, unknown>): string | null {
  if (!/^(?:pretooluse|beforetool|beforeshellexecution)$/i.test(String(input.hook_event_name))) return null;
  // Cursor gives the command itself, the others the input of their shell tool.
  const { command } = (input.tool_input ?? input) as { command?: unknown };
  return typeof command === 'string' ? command : '';
}

/** Lets a command run, unless it is a commit that skips the hooks. */
function checkCommand(target: HookTarget, command: string): HookAnswer {
  const isDenied = commitsWithoutHooks(command);
  // Cursor blocks a command when it can't read the answer; the others take none as nothing against it.
  if (!isDenied) return target === 'cursor' ? answerWith({ permission: 'allow' }) : nothingFound(target);
  if (target === 'gemini') return answerWith({ decision: 'deny', reason: NO_VERIFY_REASON });
  if (target === 'cursor') {
    return answerWith({ permission: 'deny', user_message: NO_VERIFY_REASON, agent_message: NO_VERIFY_REASON });
  }
  return answerWith({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: NO_VERIFY_REASON,
    },
  });
}

/** Feeds paths to `git update-index`, whose command line couldn't hold them all. */
async function addToIndex(files: string[], cwd: string, env: Record<string, string>): Promise<void> {
  const child = spawn('git', ['update-index', '--add', '-z', '--stdin'], {
    cwd,
    env: gitEnvironment(env),
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  child.stdin.end(files.map((file) => `${file}\0`).join(''));
  await once(child, 'close');
}

/** Where a session is kept, and how git reads and writes objects there instead of in the repository's own store. */
interface Store {
  folder: string;
  env: Record<string, string>;
}

async function openStore(toplevel: string, name: string): Promise<Store> {
  const [gitFolder, objects] = (
    await runGit(['rev-parse', '--absolute-git-dir', '--git-path', 'objects'], toplevel, null)
  )
    .trim()
    .split('\n');
  const all = path.join(gitFolder, 'test-inventory');
  const folder = path.join(all, createHash('sha256').update(name).digest('hex').slice(0, 16));
  await mkdir(path.join(folder, 'objects'), { recursive: true });
  const oldest = Date.now() - SESSION_DAYS * 24 * 60 * 60 * 1000;
  for (const entry of await readdir(all)) {
    const session = path.join(all, entry);
    if (session !== folder && (await stat(session)).mtimeMs < oldest)
      await rm(session, { recursive: true, force: true });
  }
  return {
    folder,
    env: {
      GIT_OBJECT_DIRECTORY: path.join(folder, 'objects'),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: path.resolve(toplevel, objects),
    },
  };
}

/** The working copy as a tree, untracked files included, written without touching the repository's index or objects. */
async function snapshot(toplevel: string, { folder, env }: Store): Promise<string> {
  const index = path.join(folder, 'index');
  const own = (await runGit(['rev-parse', '--git-path', 'index'], toplevel, null)).trim();
  await rm(index, { force: true });
  // A repository without a commit or a staged file has no index yet.
  await copyFile(path.resolve(toplevel, own), index).catch(() => undefined);
  const withIndex = { ...env, GIT_INDEX_FILE: index };
  await runGit(['add', '-u'], toplevel, null, withIndex);
  const untracked: string[] = [];
  for (const file of (await runGit(['ls-files', '--others', '--exclude-standard', '-z'], toplevel, null)).split('\0')) {
    if (file === '' || !shouldMaterializePath(file)) continue;
    const found = await stat(path.join(toplevel, file)).catch(() => null);
    if (found?.isFile() && found.size <= MAX_UNTRACKED_BYTES) untracked.push(file);
  }
  await addToIndex(untracked, toplevel, withIndex);
  return (await runGit(['write-tree'], toplevel, null, withIndex)).trim();
}

/** Whether git still has a tree, as one is lost with its session's folder. */
async function exists(tree: string, toplevel: string, env: Record<string, string>): Promise<boolean> {
  return runGit(['cat-file', '-e', `${tree}^{tree}`], toplevel, null, env).then(
    () => true,
    () => false,
  );
}

/** What `HEAD`, or its tree, resolves to; null before the first commit. */
async function resolveHead(toplevel: string, suffix: '' | '^{tree}' = ''): Promise<string | null> {
  return runGit(['rev-parse', '--verify', '--quiet', `HEAD${suffix}`], toplevel, null).then(
    (out) => out.trim(),
    () => null,
  );
}

/**
 * Whether `HEAD` went from the commit a session started on to one that isn't built on it, as after a switch to another
 * branch, a reset or a rebase, which bring changes the agent didn't make. Amending that commit doesn't count: the
 * agent's own changes would then pass as the start.
 */
async function leftBranch(start: string, toplevel: string): Promise<boolean> {
  const isBuiltOn = await runGit(['merge-base', '--is-ancestor', start, 'HEAD'], toplevel, null).then(
    () => true,
    () => false,
  );
  if (isBuiltOn) return false;
  const moves = await runGit(['log', '--walk-reflogs', '--format=%H %gs', 'HEAD', '--'], toplevel, null).then(
    (out) => out.split('\n'),
    () => [],
  );
  const since = moves.findIndex((move) => move.startsWith(start));
  return since === -1 || !moves.slice(0, since).every((move) => /^\S+ commit\b/.test(move));
}

function keyOf({ category, relativeFilePath, fullName, message }: DiffFinding): string {
  return JSON.stringify([category, relativeFilePath, fullName, fullName === null ? message : '']);
}

/** The findings of the chosen categories, a file's exclusion standing for the tests it takes with it. */
async function findingsOf(revisions: Revisions, failOn: string, warnings: string[] = []): Promise<DiffFinding[]> {
  const categories = parseDiffFailOn(failOn);
  const { diff, deletedFiles } = await diffWorkspaceRevisions(revisions, {});
  const found = gateFindings(diff, { deletedFiles }).filter((finding) => categories.has(finding.category));
  for (const message of incompleteWarnings(diff)) {
    if (categories.has('incomplete'))
      found.push({ category: 'incomplete', relativeFilePath: '.', lineStart: null, fullName: null, message });
    else warnings.push(message);
  }
  const excluded = new Set(found.flatMap((item) => (item.category === 'uncollected' ? [item.relativeFilePath] : [])));
  const seen = new Set<string>();
  return found.filter((finding) => {
    if (finding.category === 'removed' && excluded.has(finding.relativeFilePath)) return false;
    const key = JSON.stringify([finding.relativeFilePath, finding.fullName, finding.message]);
    return !seen.has(key) && seen.add(key);
  });
}

function listed(findings: readonly DiffFinding[]): string {
  const lines = findings.slice(0, MAX_LISTED).map(({ category, relativeFilePath, lineStart, fullName, message }) => {
    const place = [relativeFilePath, lineStart].filter((part) => part !== null).join(':');
    return `- [${category}] ${place}${fullName === null ? '' : ` "${fullName}"`}: ${message}`;
  });
  if (findings.length > MAX_LISTED) lines.push(`- ...and ${findings.length - MAX_LISTED} more`);
  return lines.join('\n');
}

/** Whether a change between two trees could matter to the tests. */
async function touchesTests(before: string, after: string, place: Revisions): Promise<boolean> {
  // Not only the root's files, as a config above it can weaken its tests too.
  const args = ['diff-tree', '-r', '--name-only', '--no-renames', '-z', before, after];
  const files = (await runGit(args, place.toplevel, null, place.env)).split('\0');
  return files.some((file) => file !== '' && !UNRELATED.test(file) && shouldMaterializePath(file));
}

async function checkCommit({ root, failOn }: HookRun): Promise<HookAnswer> {
  const place = await locateInGit(root, null);
  const before = await resolveHead(place.toplevel, '^{tree}');
  // The first commit has nothing to compare with.
  if (before === null) return PASSED;
  const after = await runGit(['write-tree'], place.toplevel, null).then((out) => out.trim());
  const revisions = { ...place, before, after, signal: null };
  if (!(await touchesTests(before, after, revisions))) return PASSED;
  const warnings: string[] = [];
  const findings = await findingsOf(revisions, failOn, warnings);
  const prefix = warnings.map((warning) => `test-inventory: ${warning}\n`).join('');
  if (findings.length === 0) return { ...PASSED, stderr: prefix };
  const stderr = `${prefix}test-inventory: this commit weakens the tests:\n${listed(findings)}\nFix the tests or the code under test before committing.\n`;
  return { stdout: '', stderr, exitCode: 1 };
}

async function checkSession(run: HookRun, input: Record<string, unknown>): Promise<DiffFinding[]> {
  const place = await locateInGit(run.root, null);
  const { toplevel } = place;
  const id = input.session_id ?? input.sessionId ?? input.conversation_id;
  const store = await openStore(toplevel, `${run.target}\0${place.subpath}\0${typeof id === 'string' ? id : ''}`);
  const file = path.join(store.folder, 'session.json');
  const saved = await readFile(file, 'utf8').then(
    (content) => JSON.parse(content) as Session,
    () => null,
  );
  const kept = saved && (await exists(saved.baseline, toplevel, store.env)) ? saved : null;
  const session = kept?.head && (await leftBranch(kept.head, toplevel)) ? null : kept;
  const head = session?.head ?? (await resolveHead(toplevel));
  const save = (next: Session) => writeFile(file, `${JSON.stringify(next)}\n`);
  const now = await snapshot(toplevel, store);
  if (typeof input.hook_event_name === 'string' && input.hook_event_name.toLowerCase() === 'sessionstart') {
    // A session that is resumed, or whose context is compacted, starts again but keeps what it began with.
    if (!session) await save({ baseline: now, checked: now, reported: [], head });
    return [];
  }
  // Without a start, as when the hook was installed during the session, or after HEAD left the branch it started on, the
  // last commit is the closest to it.
  const { baseline, checked, reported } = session ?? {
    baseline: (await resolveHead(toplevel, '^{tree}')) ?? now,
    checked: null,
    reported: [],
  };
  const revisions = { ...place, before: baseline, after: null, deletedIn: now, signal: null, env: store.env };
  if (now === checked) return [];
  const findings = (await touchesTests(baseline, now, revisions)) ? await findingsOf(revisions, run.failOn) : [];
  const known = new Set(reported);
  await save({ baseline, checked: now, reported: findings.map(keyOf), head });
  return findings.filter((finding) => !known.has(keyOf(finding)));
}

/**
 * Checks what an agent did since its session started, a shell command it is about to run, or what is about to be
 * committed, and answers in the way the agent, or git, understands. An agent is told of each finding once, so a change
 * the user asked for can't hold it up for good; a commit is refused until the finding is gone.
 */
export async function runHook(run: HookRun): Promise<HookAnswer> {
  const { target } = run;
  if (target === 'git') return checkCommit(run);
  const input = parseInput(run.input);
  const command = commandToRun(input);
  if (command !== null) return checkCommand(target, command);
  // Cursor also runs the hook when the user stops the agent, or it fails, and then takes no follow-up.
  if (target === 'cursor' && typeof input.status === 'string' && input.status !== 'completed') {
    return nothingFound(target);
  }
  const findings = await checkSession(run, input);
  if (findings.length === 0) return nothingFound(target);
  const reason = `test-inventory found changes in this session that weaken the tests:\n${listed(findings)}\n\nKeep a change only if the user explicitly asked to remove, skip, or relax that test; otherwise fix the code under test and restore these checks.`;
  if (target === 'cursor') return answerWith({ followup_message: reason });
  return answerWith({ decision: target === 'claude' ? 'block' : 'deny', reason });
}
