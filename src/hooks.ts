import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { checkFlag, checkObject, invalid, OptionsError, toPosixPath } from './options.ts';

/** Agent or git hook target supported by `initHooks()`. */
export type HookTarget = 'claude' | 'cursor' | 'gemini' | 'git';

/** Options for installing fail-closed local test-integrity hooks. */
export interface InitHooksOptions {
  /** Project root where hooks should be configured (default: `process.cwd()`). */
  root?: string;
  /** Explicit hook targets to configure; omit to auto-detect existing agent/git folders (defaulting to `claude` + `git`). */
  targets?: HookTarget[];
  /** Comma-separated `diff --fail-on` categories enforced by the hook. */
  failOn?: string;
  /** Preview file changes without writing to disk. */
  dryRun?: boolean;
}

/** Per-file action performed (or planned under `dryRun`) by `initHooks()`. */
export interface HookFileUpdate {
  target: HookTarget;
  relativeFilePath: string;
  status: 'created' | 'updated' | 'unchanged';
}

/** Result returned by `initHooks()`. */
export interface InitHooksResult {
  command: string;
  files: HookFileUpdate[];
}

const VALID_TARGETS: readonly HookTarget[] = ['claude', 'cursor', 'gemini', 'git'];
export const DEFAULT_HOOK_FAIL_ON =
  'focused,newly-skipped,assertions-weakened,vacuous,unawaited,uncollected,guardrails';

function buildGuardCommand(failOn: string): string {
  return `npx test-inventory diff --git HEAD --all --format markdown --fail-on ${failOn}`;
}

function detectTargets(root: string): HookTarget[] {
  const detected: HookTarget[] = [];
  if (existsSync(path.join(root, '.claude'))) detected.push('claude');
  if (existsSync(path.join(root, '.cursor'))) detected.push('cursor');
  if (existsSync(path.join(root, '.gemini'))) detected.push('gemini');
  if (existsSync(path.join(root, '.husky')) || existsSync(path.join(root, '.git'))) detected.push('git');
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

function readJsonObject(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  const raw = readFileSync(file, 'utf8').trim();
  if (raw === '') return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${path.basename(file)} must hold a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function hasExistingGuard(entries: unknown[]): boolean {
  return JSON.stringify(entries).includes('test-inventory diff');
}

function updateJsonFile(
  file: string,
  nextObj: Record<string, unknown>,
  existed: boolean,
  dryRun: boolean,
): 'created' | 'updated' {
  if (!dryRun) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(nextObj, null, 2)}\n`, 'utf8');
  }
  return existed ? 'updated' : 'created';
}

function configureClaude(root: string, command: string, dryRun: boolean): HookFileUpdate {
  const rel = '.claude/settings.json';
  const file = path.join(root, rel);
  const existed = existsSync(file);
  const rootObj = readJsonObject(file);
  const hooks =
    rootObj.hooks && typeof rootObj.hooks === 'object' && !Array.isArray(rootObj.hooks)
      ? { ...(rootObj.hooks as Record<string, unknown>) }
      : {};
  const stopList = Array.isArray(hooks.Stop) ? [...(hooks.Stop as unknown[])] : [];
  if (hasExistingGuard(stopList)) return { target: 'claude', relativeFilePath: rel, status: 'unchanged' };
  stopList.push({ matcher: '', hooks: [{ type: 'command', command }] });
  hooks.Stop = stopList;
  const status = updateJsonFile(file, { ...rootObj, hooks }, existed, dryRun);
  return { target: 'claude', relativeFilePath: rel, status };
}

function configureCursor(root: string, command: string, dryRun: boolean): HookFileUpdate {
  const rel = '.cursor/hooks.json';
  const file = path.join(root, rel);
  const existed = existsSync(file);
  const rootObj = readJsonObject(file);
  const hooks =
    rootObj.hooks && typeof rootObj.hooks === 'object' && !Array.isArray(rootObj.hooks)
      ? { ...(rootObj.hooks as Record<string, unknown>) }
      : {};
  const stopList = Array.isArray(hooks.stop) ? [...(hooks.stop as unknown[])] : [];
  if (hasExistingGuard(stopList)) return { target: 'cursor', relativeFilePath: rel, status: 'unchanged' };
  stopList.push({ command });
  hooks.stop = stopList;
  const version = typeof rootObj.version === 'number' ? rootObj.version : 1;
  const status = updateJsonFile(file, { version, ...rootObj, hooks }, existed, dryRun);
  return { target: 'cursor', relativeFilePath: rel, status };
}

function configureGemini(root: string, command: string, dryRun: boolean): HookFileUpdate {
  const rel = '.gemini/settings.json';
  const file = path.join(root, rel);
  const existed = existsSync(file);
  const rootObj = readJsonObject(file);
  const hooks =
    rootObj.hooks && typeof rootObj.hooks === 'object' && !Array.isArray(rootObj.hooks)
      ? { ...(rootObj.hooks as Record<string, unknown>) }
      : {};
  const afterList = Array.isArray(hooks.AfterAgent) ? [...(hooks.AfterAgent as unknown[])] : [];
  if (hasExistingGuard(afterList)) return { target: 'gemini', relativeFilePath: rel, status: 'unchanged' };
  afterList.push({
    matcher: '*',
    hooks: [{ name: 'test-inventory-guard', type: 'command', command }],
  });
  hooks.AfterAgent = afterList;
  const status = updateJsonFile(file, { ...rootObj, hooks }, existed, dryRun);
  return { target: 'gemini', relativeFilePath: rel, status };
}

function resolveGitHookFile(root: string): { file: string; rel: string } {
  const huskyDir = path.join(root, '.husky');
  if (existsSync(huskyDir) && statSync(huskyDir).isDirectory()) {
    const file = path.join(huskyDir, 'pre-commit');
    return { file, rel: toPosixPath(path.relative(root, file)) };
  }
  const dotGit = path.join(root, '.git');
  if (existsSync(dotGit) && statSync(dotGit).isDirectory()) {
    const file = path.join(dotGit, 'hooks', 'pre-commit');
    return { file, rel: toPosixPath(path.relative(root, file)) };
  }
  throw new Error('Cannot configure a git pre-commit hook: neither .git/ nor .husky/ exists in the project root.');
}

function configureGit(root: string, command: string, dryRun: boolean): HookFileUpdate {
  const { file, rel } = resolveGitHookFile(root);
  const existed = existsSync(file);
  const existing = existed ? readFileSync(file, 'utf8') : '';
  if (existing.includes('test-inventory diff')) {
    return { target: 'git', relativeFilePath: rel, status: 'unchanged' };
  }
  const block = `# test-inventory fail-closed test integrity guard\n${command}\n`;
  const content = existed
    ? `${existing.endsWith('\n') ? existing : `${existing}\n`}\n${block}`
    : `#!/bin/sh\nset -e\n\n${block}`;
  if (!dryRun) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
    chmodSync(file, 0o755);
  }
  return { target: 'git', relativeFilePath: rel, status: existed ? 'updated' : 'created' };
}

/**
 * Installs idempotent, fail-closed local hooks for Claude Code, Cursor, Gemini CLI and/or Git `pre-commit` so newly
 * skipped tests, focused `.only` tests, weakened assertions and config exclusions are blocked locally with exit code 1.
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
  const failOn = (checked.failOn ?? DEFAULT_HOOK_FAIL_ON).trim();
  const targets = parseTargets(checked.targets, root);
  const command = buildGuardCommand(failOn);

  const files: HookFileUpdate[] = [];
  for (const target of targets) {
    if (target === 'claude') files.push(configureClaude(root, command, dryRun));
    else if (target === 'cursor') files.push(configureCursor(root, command, dryRun));
    else if (target === 'gemini') files.push(configureGemini(root, command, dryRun));
    else files.push(configureGit(root, command, dryRun));
  }
  return { command, files };
}
