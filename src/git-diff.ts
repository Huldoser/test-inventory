import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { diffInventories, diffWorkspace, type InventoryDiff, type WorkspaceDiff } from './diff.ts';
import { gitEnvironment, ignoredGlobs, LIST_IGNORED } from './git.ts';
import { diffTreeGuardrails, selectionProblem } from './guardrails.ts';
import {
  checkFlag,
  checkObject,
  checkSignal,
  checkString,
  invalid,
  OptionsError,
  toPosixPath,
  type ScanOptions,
  type WorkspaceScanOptions,
} from './options.ts';
import { scan } from './scan.ts';
import type { Inventory, WorkspaceInventory } from './types.ts';
import { scanWorkspace } from './workspace.ts';

const execFileAsync = promisify(execFile);

const SKIPPED_BINARY_ASSET =
  /\.(?:png|jpe?g|gif|webp|avif|ico|mp4|webm|mov|mp3|wav|ogg|flac|pdf|zip|tar|gz|tgz|bz2|xz|7z|wasm|node|exe|dll|so|dylib|ttf|otf|woff2?)$/i;
const SNAPSHOT_SEGMENT = /(?:^|\/)(?:__snapshots__|__image_snapshots__|[^/]+-snapshots)(?:\/|$)/i;

/** Options for comparing test inventories across git revisions. */
export interface GitDiffOptions extends ScanOptions {
  /** Git commit, branch or tag to scan as the base revision. */
  baseRef: string;
  /** Optional git commit, branch or tag to scan as the head revision; omit to compare against the working tree. */
  headRef?: string;
  /** Compare against the staged files, as a pre-commit hook needs, instead of the working tree. */
  staged?: boolean;
}

/** Result of comparing test inventories across git revisions. */
export interface GitDiffResult {
  /** Resolved 40-character commit SHA of `baseRef`. */
  baseCommit: string;
  /** Resolved 40-character commit SHA of `headRef`, or `null` when comparing against the working tree or staged files. */
  headCommit: string | null;
  /** Files under the root that the head no longer has, sorted; `evaluateDiffFailOn()` takes them as an option. */
  deletedFiles: string[];
  /** The inventory diff between base and head. */
  diff: InventoryDiff;
}

/** Options for comparing multi-runner workspace scans across git revisions. */
export interface WorkspaceGitDiffOptions extends WorkspaceScanOptions {
  /** Git commit, branch or tag to scan as the base revision. */
  baseRef: string;
  /** Optional git commit, branch or tag to scan as the head revision; omit to compare against the working tree. */
  headRef?: string;
  /** Compare against the staged files, as a pre-commit hook needs, instead of the working tree. */
  staged?: boolean;
}

/** Result of comparing multi-runner workspace scans across git revisions. */
export interface WorkspaceGitDiffResult {
  /** Resolved 40-character commit SHA of `baseRef`. */
  baseCommit: string;
  /** Resolved 40-character commit SHA of `headRef`, or `null` when comparing against the working tree or staged files. */
  headCommit: string | null;
  /** Files under the root that the head no longer has, sorted; `evaluateDiffFailOn()` takes them as an option. */
  deletedFiles: string[];
  /** The workspace diff between base and head. */
  diff: WorkspaceDiff;
}

interface TreeEntry {
  oid: string;
  relativePath: string;
}

/** The staged files as a tree; git refuses while a merge has conflicts. */
async function stagedTree(toplevel: string, signal: AbortSignal | null): Promise<string> {
  try {
    return (await runGit(['write-tree'], toplevel, signal)).trim();
  } catch {
    throw new Error('Could not read the staged files. Resolve the merge conflicts first.');
  }
}

export function shouldMaterializePath(relativePath: string): boolean {
  return !SKIPPED_BINARY_ASSET.test(relativePath) || SNAPSHOT_SEGMENT.test(relativePath);
}

export function runGit(
  args: string[],
  cwd: string,
  signal: AbortSignal | null,
  env?: Record<string, string>,
): Promise<string> {
  signal?.throwIfAborted();
  return execFileAsync('git', args, {
    cwd,
    env: gitEnvironment(env),
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    signal: signal ?? undefined,
  }).then((result) => result.stdout);
}

/** Rejects refs that look like git options or contain control characters or surrounding whitespace. */
function checkRef(value: unknown, option: string): string {
  const ref = checkString(value, option);
  if (ref.startsWith('-') || /[\0\r\n]/.test(ref) || ref.trim() !== ref) {
    throw invalid(option, 'a git branch, tag or commit SHA');
  }
  return ref;
}

async function resolveCommit(ref: string, option: string, cwd: string, signal: AbortSignal | null): Promise<string> {
  try {
    const out = await runGit(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], cwd, signal);
    return out.trim();
  } catch {
    throw new Error(`Could not resolve git ref "${ref}" for ${option}. Check that the ref exists.`);
  }
}

const MAX_CONCURRENT_WRITES = 64;
const MAX_NODE_MODULES_DEPTH = 4;

/**
 * Streams every blob listed in `entries` from a single `git cat-file --batch` process directly to `dest` with bounded
 * write concurrency so large repositories neither hold unbounded buffers in memory nor exhaust file descriptors.
 */
async function materializeBlobs(
  entries: TreeEntry[],
  dest: string,
  cwd: string,
  signal: AbortSignal | null,
  env: Record<string, string> | undefined,
): Promise<void> {
  if (entries.length === 0) return;
  const createdDirs = new Set<string>([dest]);
  const child = spawn('git', ['cat-file', '--batch'], {
    cwd,
    env: gitEnvironment(env),
    stdio: ['pipe', 'pipe', 'ignore'],
    signal: signal ?? undefined,
  });

  const writeEntry = async (relativePath: string, data: Buffer): Promise<void> => {
    const target = path.resolve(dest, relativePath);
    const dir = path.dirname(target);
    if (!createdDirs.has(dir)) {
      await mkdir(dir, { recursive: true });
      createdDirs.add(dir);
    }
    await writeFile(target, data);
  };

  // Reading waits for the writes of what was read, and git waits for the reading. No write is left alone while waiting
  // for more output, as its error would then have nobody to go to.
  const read = async (): Promise<void> => {
    let buffer: Buffer = Buffer.alloc(0);
    let next = 0;
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      buffer = Buffer.concat([buffer, chunk]);
      const files: [relativePath: string, data: Buffer][] = [];
      for (let newline = buffer.indexOf(0x0a); newline !== -1; newline = buffer.indexOf(0x0a)) {
        const header = buffer.subarray(0, newline).toString('utf8');
        const end = newline + 1 + Number(header.slice(header.lastIndexOf(' ') + 1));
        if (buffer.length <= end) break;
        files.push([entries[next++].relativePath, buffer.subarray(newline + 1, end)]);
        buffer = buffer.subarray(end + 1);
      }
      for (let at = 0; at < files.length; at += MAX_CONCURRENT_WRITES) {
        await Promise.all(files.slice(at, at + MAX_CONCURRENT_WRITES).map((file) => writeEntry(...file)));
      }
    }
  };
  const reading = read();
  const closing = [once(child, 'close'), once(child.stdin, 'close')];
  child.stdin.end(`${entries.map((entry) => entry.oid).join('\n')}\n`);
  try {
    await Promise.all([reading, ...closing]);
  } catch (error) {
    // Git would wait forever on output nobody reads any more, and waiting for it to close releases its cwd on Windows.
    child.stdin.destroy();
    child.kill();
    await Promise.allSettled([reading, ...closing]);
    throw error;
  }

  signal?.throwIfAborted();
}

/** Untracked `.gitignore`d globs present in `realRoot`, excluded when comparing a git commit against the working tree. */
async function gitIgnoredUntracked(realRoot: string, signal: AbortSignal | null): Promise<string[]> {
  try {
    return ignoredGlobs(await runGit(LIST_IGNORED, realRoot, signal));
  } catch {
    signal?.throwIfAborted();
    // Git refuses to list folders from inside one it ignores; there is nothing to leave out of that one.
    return [];
  }
}

/** Links root and nested workspace `node_modules` folders (up to depth 4) whose parent folder exists in `tempDir`. */
async function linkNodeModules(liveDir: string, tempDir: string, depth = 0): Promise<void> {
  const liveModules = path.join(liveDir, 'node_modules');
  const tempModules = path.join(tempDir, 'node_modules');
  if (existsSync(liveModules) && !existsSync(tempModules)) {
    await symlink(liveModules, tempModules, 'junction');
  }
  if (depth >= MAX_NODE_MODULES_DEPTH) return;
  for (const entry of await readdir(liveDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name === '.git') continue;
    const nextTemp = path.join(tempDir, entry.name);
    if (existsSync(nextTemp)) {
      await linkNodeModules(path.join(liveDir, entry.name), nextTemp, depth + 1);
    }
  }
}

/**
 * Materializes a commit or tree git holds from `toplevel` under a disposable temporary directory outside the project (so
 * monorepo root manifests, lockfiles, tsconfigs and sibling workspace packages stay intact when `subpath` is a
 * sub-package), links read-only `node_modules` for symmetric `tsconfig` `extends` and runner version resolution, and
 * scans the requested root.
 */
async function withGitTree<T>(
  tree: string,
  toplevel: string,
  subpath: string,
  signal: AbortSignal | null,
  env: Record<string, string> | undefined,
  run: (root: string) => Promise<T>,
): Promise<T> {
  const raw = await runGit(['ls-tree', '-r', '-z', tree], toplevel, signal, env);
  const entries: TreeEntry[] = [];
  for (const line of raw.split('\0')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    const meta = line.slice(0, tab).split(' ');
    const mode = meta[0];
    const oid = meta[2];
    const file = line.slice(tab + 1);
    // Only regular files (100644/100755); skip symlinks (120000) and submodules (160000) for isolation.
    if (mode !== '100644' && mode !== '100755') continue;
    if (!shouldMaterializePath(file)) continue;
    entries.push({ oid, relativePath: file });
  }
  const tempToplevel = await realpath(await mkdtemp(path.join(tmpdir(), 'test-inventory-git-')));
  try {
    await materializeBlobs(entries, tempToplevel, toplevel, signal, env);
    await linkNodeModules(toplevel, tempToplevel);
    const scanRoot = subpath === '' ? tempToplevel : path.join(tempToplevel, subpath);
    await mkdir(scanRoot, { recursive: true });
    return await run(scanRoot);
  } finally {
    await rm(tempToplevel, { recursive: true, force: true });
  }
}

/** The two revisions to compare: trees or commits git knows, and where the working copy is. */
export interface Revisions {
  toplevel: string;
  realRoot: string;
  /** The root's path inside the repository; `''` for its top folder. */
  subpath: string;
  before: string;
  /** Null for the working copy. */
  after: string | null;
  /** The tree to look for deleted files in, when the working copy itself is compared. */
  deletedIn?: string;
  signal: AbortSignal | null;
  /** Where git finds objects kept outside the repository's own. */
  env?: Record<string, string>;
}

/** Where a folder is in the git repository around it. */
export async function locateInGit(
  root: string,
  signal: AbortSignal | null,
): Promise<Pick<Revisions, 'toplevel' | 'realRoot' | 'subpath'>> {
  let toplevel: string;
  try {
    toplevel = await realpath((await runGit(['rev-parse', '--show-toplevel'], root, signal)).trim());
  } catch {
    throw new Error(
      'The project root is not inside a git repository. Save JSON scans and use diffInventories() instead.',
    );
  }
  const realRoot = await realpath(root);
  return { toplevel, realRoot, subpath: toPosixPath(path.relative(toplevel, realRoot)) };
}

/** Files under the root that git has in the first revision and not in the second, from the root. */
async function deletedFiles({ realRoot, before, after, deletedIn, signal, env }: Revisions): Promise<string[]> {
  const to = after ?? deletedIn;
  const args = ['diff', '--name-only', '--diff-filter=D', '--no-renames', '--no-ext-diff', '--relative', '-z', before];
  const raw = await runGit(to === undefined ? args : [...args, to], realRoot, signal, env);
  return raw
    .split('\0')
    .filter((file) => file.length > 0)
    .sort();
}

// A missing match is evidence of removal only if the file disappeared or its selection is known.
// Work runner by runner so an unreadable config cannot mask a regression in another suite.
function reconcileSelection(
  diff: InventoryDiff | WorkspaceDiff,
  after: Inventory | WorkspaceInventory,
  root: string,
): void {
  const inventories = 'inventories' in after ? after.inventories : [after];
  for (const entry of 'diffs' in diff ? diff.diffs : [diff]) {
    const inventory = inventories.find((item) => item.framework === entry.framework);
    if (!inventory) continue;
    const problem = selectionProblem(inventory, root);
    const scanned = new Set(inventory.files.map((file) => file.relativeFilePath));
    const uncertain = new Map<string, string>();
    entry.changes = entry.changes.filter((change) => {
      if (change.after !== null) return true;
      const file = change.before.relativeFilePath;
      const diagnostic = problem(file);
      if (!diagnostic || scanned.has(file) || !existsSync(path.join(root, file))) return true;
      uncertain.set(file, `${diagnostic.relativeFilePath}: ${diagnostic.message}`);
      entry.summary.removed--;
      if (entry !== diff) diff.summary.removed--;
      return false;
    });
    if (uncertain.size) {
      const files = [...uncertain.keys()].sort().join(', ');
      const warning = `Selection unknown (${entry.framework}) for ${files}. ${[...new Set(uncertain.values())].join(' ')} Use test-inventory explain on an affected file.`;
      entry.warnings.push(warning);
      if (entry !== diff) diff.warnings.push(warning);
    }
  }
}

/** Scans both revisions the same way and compares them, guardrails outside the tests included. */
async function compare<S extends Inventory | WorkspaceInventory, D extends InventoryDiff | WorkspaceDiff>(
  revisions: Revisions,
  scanAt: (root: string, ignored: string[]) => Promise<S>,
  diffOf: (before: S, after: S) => D,
): Promise<{ diff: D; deletedFiles: string[] }> {
  const { toplevel, realRoot, subpath, signal, env } = revisions;
  const at = <T>(tree: string, run: (root: string) => Promise<T>) =>
    withGitTree(tree, toplevel, subpath, signal, env, run);
  const diff = await at(revisions.before, async (beforeRoot) => {
    const before = await scanAt(beforeRoot, []);
    const against = async (afterRoot: string, ignored: string[]) => {
      const after = await scanAt(afterRoot, ignored);
      const found = diffOf(before, after);
      reconcileSelection(found, after, afterRoot);
      return {
        ...found,
        guardrails: diffTreeGuardrails(beforeRoot, afterRoot, before, after, ignored, found.guardrails),
      };
    };
    return revisions.after === null
      ? against(realRoot, await gitIgnoredUntracked(realRoot, signal))
      : at(revisions.after, (afterRoot) => against(afterRoot, []));
  });
  return { diff, deletedFiles: await deletedFiles(revisions) };
}

async function resolveGitContext(
  options: unknown,
): Promise<Revisions & { baseCommit: string; headCommit: string | null }> {
  const checked = checkObject(options, 'options');
  const baseRef = checkRef(checked.baseRef, 'options.baseRef');
  const headRef = checked.headRef === undefined ? null : checkRef(checked.headRef, 'options.headRef');
  const staged = checkFlag(checked.staged, 'options.staged');
  if (staged && headRef !== null) {
    throw new OptionsError('options.staged compares with the staged files, so it does not go with options.headRef.');
  }
  const signal = checkSignal(checked.signal, 'options.signal');
  signal?.throwIfAborted();
  if (checked.root !== undefined && (typeof checked.root !== 'string' || checked.root === '')) {
    throw invalid('options.root', 'a non-empty string');
  }
  const root = path.resolve(checked.root ?? process.cwd());
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw invalid('options.root', `a directory, and ${root} is not one`);
  }
  const place = await locateInGit(root, signal);
  const baseCommit = await resolveCommit(baseRef, 'options.baseRef', place.toplevel, signal);
  const headCommit = headRef === null ? null : await resolveCommit(headRef, 'options.headRef', place.toplevel, signal);
  const after = staged ? await stagedTree(place.toplevel, signal) : headCommit;
  return { ...place, before: baseCommit, after, signal, baseCommit, headCommit };
}

/**
 * Compares test inventories between `baseRef` and `headRef`, the staged files or the current working tree, without
 * modifying the repository or creating worktrees inside it.
 */
export async function diffGit(options: GitDiffOptions): Promise<GitDiffResult> {
  const { baseCommit, headCommit, ...revisions } = await resolveGitContext(options);
  const baseIgnore = options.ignore ?? [];
  const scanOptions: ScanOptions = {
    patterns: options.patterns,
    framework: options.framework,
    frameworkVersion: options.frameworkVersion,
    comments: options.comments,
    expandCases: options.expandCases,
    testPackages: options.testPackages,
    assertionHelpers: options.assertionHelpers,
    signal: options.signal,
  };
  const found = await compare(
    revisions,
    (root, ignored) =>
      scan({ ...scanOptions, ignore: ignored.length > 0 ? [...baseIgnore, ...ignored] : options.ignore, root }),
    diffInventories,
  );
  return { baseCommit, headCommit, ...found };
}

/** Compares multi-runner workspace scans of two revisions already looked up in git. */
export async function diffWorkspaceRevisions(
  revisions: Revisions,
  options: Omit<WorkspaceScanOptions, 'root'>,
): Promise<{ diff: WorkspaceDiff; deletedFiles: string[] }> {
  const baseIgnore = options.ignore ?? [];
  const scanOptions: WorkspaceScanOptions = {
    patterns: options.patterns,
    frameworks: options.frameworks,
    comments: options.comments,
    expandCases: options.expandCases,
    testPackages: options.testPackages,
    assertionHelpers: options.assertionHelpers,
    signal: options.signal,
  };
  return compare(
    revisions,
    (root, ignored) =>
      scanWorkspace({
        ...scanOptions,
        ignore: ignored.length > 0 ? [...baseIgnore, ...ignored] : options.ignore,
        root,
      }),
    diffWorkspace,
  );
}

/**
 * Compares multi-runner workspace scans between `baseRef` and `headRef`, the staged files or the current working tree,
 * without modifying the repository or creating worktrees inside it.
 */
export async function diffWorkspaceGit(options: WorkspaceGitDiffOptions): Promise<WorkspaceGitDiffResult> {
  const { baseCommit, headCommit, ...revisions } = await resolveGitContext(options);
  return { baseCommit, headCommit, ...(await diffWorkspaceRevisions(revisions, options)) };
}
