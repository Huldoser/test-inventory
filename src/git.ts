import { execFileSync } from 'node:child_process';

/**
 * The environment git runs in. For a hook in a linked worktree, git sets GIT_DIR without the folder it belongs to, and
 * every folder then passes for the top of the repository, so git is left to find it again.
 */
export function gitEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const { GIT_DIR, ...rest } = process.env;
  const isHook = rest.GIT_PREFIX !== undefined && rest.GIT_WORK_TREE === undefined;
  return { ...rest, ...(GIT_DIR === undefined || isHook ? {} : { GIT_DIR }), ...extra };
}

/** Lists what `.gitignore` leaves out below a folder: a folder with nothing else in it once, not file by file. */
export const LIST_IGNORED = ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'];

/**
 * The globs that match what `LIST_IGNORED` prints. A character with a meaning in a glob is escaped, or on Windows,
 * where a `\` in a glob is a path separator, matched as any one character.
 */
export function ignoredGlobs(listed: string, platform: NodeJS.Platform = process.platform): string[] {
  return (
    listed
      .split('\0')
      // `./` stands for the folder itself, which someone who scans it wants read.
      .filter((entry) => entry !== '' && entry !== './')
      .map((entry) => {
        const literal = entry.replace(/[()[\]{}*?!+@|\\]/g, platform === 'win32' ? '?' : '\\$&');
        return literal.endsWith('/') ? `${literal}**` : literal;
      })
  );
}

/** The globs of what `.gitignore` leaves out below a folder; none outside a repository or in an ignored folder. */
export function gitIgnoredGlobs(root: string): string[] {
  try {
    return ignoredGlobs(
      execFileSync('git', LIST_IGNORED, {
        cwd: root,
        env: gitEnvironment(),
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
  } catch {
    return [];
  }
}
