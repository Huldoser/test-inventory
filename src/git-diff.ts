import { execFile, spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { diffInventories, diffWorkspace, type InventoryDiff, type WorkspaceDiff } from './diff.ts';
import {
  checkObject,
  checkSignal,
  checkString,
  invalid,
  toPosixPath,
  type ScanOptions,
  type WorkspaceScanOptions,
} from './options.ts';
import { scan } from './scan.ts';
import { scanWorkspace } from './workspace.ts';

const execFileAsync = promisify(execFile);

/** Options for comparing test inventories across git revisions. */
export interface GitDiffOptions extends ScanOptions {
  /** Git commit, branch or tag to scan as the base revision. */
  baseRef: string;
  /** Optional git commit, branch or tag to scan as the head revision; omit to compare against the working tree. */
  headRef?: string;
}

/** Result of comparing test inventories across git revisions. */
export interface GitDiffResult {
  /** Resolved 40-character commit SHA of `baseRef`. */
  baseCommit: string;
  /** Resolved 40-character commit SHA of `headRef`, or `null` when comparing against the working tree. */
  headCommit: string | null;
  /** The inventory diff between base and head. */
  diff: InventoryDiff;
}

/** Options for comparing multi-runner workspace scans across git revisions. */
export interface WorkspaceGitDiffOptions extends WorkspaceScanOptions {
  /** Git commit, branch or tag to scan as the base revision. */
  baseRef: string;
  /** Optional git commit, branch or tag to scan as the head revision; omit to compare against the working tree. */
  headRef?: string;
}

/** Result of comparing multi-runner workspace scans across git revisions. */
export interface WorkspaceGitDiffResult {
  /** Resolved 40-character commit SHA of `baseRef`. */
  baseCommit: string;
  /** Resolved 40-character commit SHA of `headRef`, or `null` when comparing against the working tree. */
  headCommit: string | null;
  /** The workspace diff between base and head. */
  diff: WorkspaceDiff;
}

interface TreeEntry {
  oid: string;
  relativePath: string;
}

function runGit(args: string[], cwd: string, signal: AbortSignal | null): Promise<string> {
  signal?.throwIfAborted();
  return execFileAsync('git', args, {
    cwd,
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

/** Reads every blob listed in `entries` with a single `git cat-file --batch` call and writes them under `dest`. */
async function materializeBlobs(
  entries: TreeEntry[],
  dest: string,
  cwd: string,
  signal: AbortSignal | null,
): Promise<void> {
  if (entries.length === 0) return;
  const bytes = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn('git', ['cat-file', '--batch'], {
      cwd,
      stdio: ['pipe', 'pipe', 'ignore'],
      signal: signal ?? undefined,
    });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', () => {
      resolve(Buffer.concat(chunks));
    });
    child.stdin.end(`${entries.map((entry) => entry.oid).join('\n')}\n`);
  });

  const createdDirs = new Set<string>([dest]);
  let offset = 0;
  for (const entry of entries) {
    signal?.throwIfAborted();
    const newline = bytes.indexOf(0x0a, offset);
    const header = bytes.subarray(offset, newline).toString('utf8');
    const size = Number(header.slice(header.lastIndexOf(' ') + 1));
    const start = newline + 1;
    const end = start + size;
    offset = end + 1;
    const target = path.resolve(dest, entry.relativePath);
    const dir = path.dirname(target);
    if (!createdDirs.has(dir)) {
      await mkdir(dir, { recursive: true });
      createdDirs.add(dir);
    }
    await writeFile(target, bytes.subarray(start, end));
  }
}

/** Materializes a committed git tree under a disposable temporary directory outside the project and scans it. */
async function withGitCommit<T>(
  commit: string,
  toplevel: string,
  subpath: string,
  signal: AbortSignal | null,
  run: (root: string) => Promise<T>,
): Promise<T> {
  const treeArgs = subpath === '' ? ['ls-tree', '-r', '-z', commit] : ['ls-tree', '-r', '-z', commit, '--', subpath];
  const raw = await runGit(treeArgs, toplevel, signal);
  const prefix = subpath === '' ? '' : `${subpath}/`;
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
    const relativePath = file.slice(prefix.length);
    entries.push({ oid, relativePath });
  }
  const tempRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'test-inventory-git-')));
  try {
    await materializeBlobs(entries, tempRoot, toplevel, signal);
    return await run(tempRoot);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

async function resolveGitContext(options: unknown): Promise<{
  toplevel: string;
  realRoot: string;
  subpath: string;
  baseCommit: string;
  headCommit: string | null;
  signal: AbortSignal | null;
}> {
  const checked = checkObject(options, 'options');
  const baseRef = checkRef(checked.baseRef, 'options.baseRef');
  const headRef = checked.headRef === undefined ? null : checkRef(checked.headRef, 'options.headRef');
  const signal = checkSignal(checked.signal, 'options.signal');
  signal?.throwIfAborted();
  if (checked.root !== undefined && (typeof checked.root !== 'string' || checked.root === '')) {
    throw invalid('options.root', 'a non-empty string');
  }
  const root = path.resolve(checked.root ?? process.cwd());
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw invalid('options.root', `a directory, and ${root} is not one`);
  }
  let toplevel: string;
  try {
    toplevel = await realpath((await runGit(['rev-parse', '--show-toplevel'], root, signal)).trim());
  } catch {
    throw new Error(
      'The project root is not inside a git repository. Save JSON scans and use diffInventories() instead.',
    );
  }
  const realRoot = await realpath(root);
  const subpath = toPosixPath(path.relative(toplevel, realRoot));
  const baseCommit = await resolveCommit(baseRef, 'options.baseRef', toplevel, signal);
  const headCommit = headRef === null ? null : await resolveCommit(headRef, 'options.headRef', toplevel, signal);
  return { toplevel, realRoot, subpath, baseCommit, headCommit, signal };
}

/**
 * Compares test inventories between `baseRef` and either `headRef` or the current working tree, without modifying
 * the repository or creating worktrees inside it.
 */
export async function diffGit(options: GitDiffOptions): Promise<GitDiffResult> {
  const { toplevel, realRoot, subpath, baseCommit, headCommit, signal } = await resolveGitContext(options);
  const scanOptions: ScanOptions = {
    patterns: options.patterns,
    framework: options.framework,
    ignore: options.ignore,
    frameworkVersion: options.frameworkVersion,
    comments: options.comments,
    expandCases: options.expandCases,
    testPackages: options.testPackages,
    assertionHelpers: options.assertionHelpers,
    signal: options.signal,
  };
  const scanAt = (root: string) => scan({ ...scanOptions, root });
  const before = await withGitCommit(baseCommit, toplevel, subpath, signal, scanAt);
  const after =
    headCommit === null ? await scanAt(realRoot) : await withGitCommit(headCommit, toplevel, subpath, signal, scanAt);
  return { baseCommit, headCommit, diff: diffInventories(before, after) };
}

/**
 * Compares multi-runner workspace scans between `baseRef` and either `headRef` or the current working tree, without
 * modifying the repository or creating worktrees inside it.
 */
export async function diffWorkspaceGit(options: WorkspaceGitDiffOptions): Promise<WorkspaceGitDiffResult> {
  const { toplevel, realRoot, subpath, baseCommit, headCommit, signal } = await resolveGitContext(options);
  const scanOptions: WorkspaceScanOptions = {
    patterns: options.patterns,
    frameworks: options.frameworks,
    ignore: options.ignore,
    comments: options.comments,
    expandCases: options.expandCases,
    testPackages: options.testPackages,
    assertionHelpers: options.assertionHelpers,
    signal: options.signal,
  };
  const scanAt = (root: string) => scanWorkspace({ ...scanOptions, root });
  const before = await withGitCommit(baseCommit, toplevel, subpath, signal, scanAt);
  const after =
    headCommit === null ? await scanAt(realRoot) : await withGitCommit(headCommit, toplevel, subpath, signal, scanAt);
  return { baseCommit, headCommit, diff: diffWorkspace(before, after) };
}
