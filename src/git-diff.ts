import { execFile, spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { diffInventories, diffWorkspace, type InventoryDiff, type WorkspaceDiff } from './diff.ts';
import { diffTreeGuardrails } from './guardrails.ts';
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

const SKIPPED_BINARY_ASSET =
  /\.(?:png|jpe?g|gif|webp|avif|ico|mp4|webm|mov|mp3|wav|ogg|flac|pdf|zip|tar|gz|tgz|bz2|xz|7z|wasm|node|exe|dll|so|dylib|ttf|otf|woff2?)$/i;
const SNAPSHOT_SEGMENT = /(?:^|\/)(?:__snapshots__|__image_snapshots__|[^/]+-snapshots)(?:\/|$)/i;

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

function shouldMaterializePath(relativePath: string): boolean {
  return !SKIPPED_BINARY_ASSET.test(relativePath) || SNAPSHOT_SEGMENT.test(relativePath);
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

/**
 * Streams every blob listed in `entries` from a single `git cat-file --batch` process directly to `dest` without
 * buffering the whole repository in memory.
 */
async function materializeBlobs(
  entries: TreeEntry[],
  dest: string,
  cwd: string,
  signal: AbortSignal | null,
): Promise<void> {
  if (entries.length === 0) return;
  const createdDirs = new Set<string>([dest]);
  const child = spawn('git', ['cat-file', '--batch'], {
    cwd,
    stdio: ['pipe', 'pipe', 'ignore'],
    signal: signal ?? undefined,
  });

  const writes: Promise<void>[] = [];
  const writeEntry = async (relativePath: string, data: Buffer): Promise<void> => {
    const target = path.resolve(dest, relativePath);
    const dir = path.dirname(target);
    if (!createdDirs.has(dir)) {
      await mkdir(dir, { recursive: true });
      createdDirs.add(dir);
    }
    await writeFile(target, data);
  };

  await new Promise<void>((resolve, reject) => {
    let buffer: Buffer = Buffer.alloc(0);
    let entryIndex = 0;

    const drain = () => {
      while (entryIndex < entries.length) {
        const newline = buffer.indexOf(0x0a);
        if (newline === -1) return;
        const header = buffer.subarray(0, newline).toString('utf8');
        const size = Number(header.slice(header.lastIndexOf(' ') + 1));
        const total = newline + 1 + size + 1;
        if (buffer.length < total) return;
        const payload = Buffer.from(buffer.subarray(newline + 1, newline + 1 + size));
        buffer = buffer.subarray(total);
        const entry = entries[entryIndex++];
        writes.push(writeEntry(entry.relativePath, payload));
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      drain();
    });
    child.on('error', reject);
    child.on('close', () => {
      resolve();
    });
    child.stdin.end(`${entries.map((entry) => entry.oid).join('\n')}\n`);
  });

  signal?.throwIfAborted();
  await Promise.all(writes);
}

/** Untracked `.gitignore`d files present in `realRoot`, excluded when comparing a git commit against the working tree. */
async function gitIgnoredUntracked(realRoot: string, signal: AbortSignal | null): Promise<string[]> {
  const raw = await runGit(['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], realRoot, signal);
  return raw
    .split('\0')
    .filter((file) => file.length > 0)
    .map(toPosixPath);
}

/**
 * Materializes a committed git tree from `toplevel` under a disposable temporary directory outside the project (so
 * monorepo root manifests, lockfiles, tsconfigs and sibling workspace packages stay intact when `subpath` is a
 * sub-package), links read-only `node_modules` for symmetric `tsconfig` `extends` and runner version resolution, and
 * scans the requested root.
 */
async function withGitCommit<T>(
  commit: string,
  toplevel: string,
  subpath: string,
  signal: AbortSignal | null,
  run: (root: string) => Promise<T>,
): Promise<T> {
  const raw = await runGit(['ls-tree', '-r', '-z', commit], toplevel, signal);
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
    await materializeBlobs(entries, tempToplevel, toplevel, signal);
    const liveNodeModules = path.join(toplevel, 'node_modules');
    const tempNodeModules = path.join(tempToplevel, 'node_modules');
    if (existsSync(liveNodeModules) && !existsSync(tempNodeModules)) {
      await symlink(liveNodeModules, tempNodeModules, 'junction');
    }
    const scanRoot = subpath === '' ? tempToplevel : path.join(tempToplevel, subpath);
    await mkdir(scanRoot, { recursive: true });
    return await run(scanRoot);
  } finally {
    await rm(tempToplevel, { recursive: true, force: true });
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
  const baseIgnore = options.ignore ?? [];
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
  const scanAt = (root: string, extraIgnore: string[] = []) =>
    scan({
      ...scanOptions,
      ignore: extraIgnore.length > 0 ? [...baseIgnore, ...extraIgnore] : options.ignore,
      root,
    });
  const diff = await withGitCommit(baseCommit, toplevel, subpath, signal, async (beforeRoot) => {
    const before = await scanAt(beforeRoot);
    if (headCommit === null) {
      const ignored = await gitIgnoredUntracked(realRoot, signal);
      const after = await scanAt(realRoot, ignored);
      const baseDiff = diffInventories(before, after);
      return {
        ...baseDiff,
        guardrails: diffTreeGuardrails(beforeRoot, realRoot, before, after, ignored, baseDiff.guardrails),
      };
    }
    return withGitCommit(headCommit, toplevel, subpath, signal, async (afterRoot) => {
      const after = await scanAt(afterRoot);
      const baseDiff = diffInventories(before, after);
      return {
        ...baseDiff,
        guardrails: diffTreeGuardrails(beforeRoot, afterRoot, before, after, [], baseDiff.guardrails),
      };
    });
  });
  return { baseCommit, headCommit, diff };
}

/**
 * Compares multi-runner workspace scans between `baseRef` and either `headRef` or the current working tree, without
 * modifying the repository or creating worktrees inside it.
 */
export async function diffWorkspaceGit(options: WorkspaceGitDiffOptions): Promise<WorkspaceGitDiffResult> {
  const { toplevel, realRoot, subpath, baseCommit, headCommit, signal } = await resolveGitContext(options);
  const baseIgnore = options.ignore ?? [];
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
  const scanAt = (root: string, extraIgnore: string[] = []) =>
    scanWorkspace({
      ...scanOptions,
      ignore: extraIgnore.length > 0 ? [...baseIgnore, ...extraIgnore] : options.ignore,
      root,
    });
  const diff = await withGitCommit(baseCommit, toplevel, subpath, signal, async (beforeRoot) => {
    const before = await scanAt(beforeRoot);
    if (headCommit === null) {
      const ignored = await gitIgnoredUntracked(realRoot, signal);
      const after = await scanAt(realRoot, ignored);
      const baseDiff = diffWorkspace(before, after);
      return {
        ...baseDiff,
        guardrails: diffTreeGuardrails(beforeRoot, realRoot, before, after, ignored, baseDiff.guardrails),
      };
    }
    return withGitCommit(headCommit, toplevel, subpath, signal, async (afterRoot) => {
      const after = await scanAt(afterRoot);
      const baseDiff = diffWorkspace(before, after);
      return {
        ...baseDiff,
        guardrails: diffTreeGuardrails(beforeRoot, afterRoot, before, after, [], baseDiff.guardrails),
      };
    });
  });
  return { baseCommit, headCommit, diff };
}
