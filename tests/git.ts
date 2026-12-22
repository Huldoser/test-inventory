import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { run } from '../src/cli.ts';
import { project } from './project.ts';

/** Runs git with an author of its own, whatever the computer's git settings are. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Trading Bot',
      GIT_AUTHOR_EMAIL: 'bot@trading.example',
      GIT_COMMITTER_NAME: 'Trading Bot',
      GIT_COMMITTER_EMAIL: 'bot@trading.example',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  }).trim();
}

/** Writes files into a folder; null deletes one. */
export function write(root: string, files: Record<string, string | null>): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    if (content === null) {
      rmSync(file);
      continue;
    }
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

/** A temporary git repository with one commit of the files. */
export function repository(files: Record<string, string>): string {
  const root = project(files);
  git(root, 'init', '-q', '-b', 'main');
  commit(root);
  return root;
}

export function commit(root: string): void {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '--no-verify', '-m', 'Update the trading app');
}

/** Runs the command line in a folder, with what it reads from standard input and the environment. */
export async function runCli(
  argv: string[],
  cwd: string,
  { input, env, isTTY }: { input?: string; env?: Record<string, string>; isTTY?: boolean } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const written = { stdout: '', stderr: '' };
  const capture = (name: keyof typeof written) =>
    new Writable({
      write(chunk, _encoding, done) {
        written[name] += String(chunk);
        done();
      },
    });
  const stdin = input === undefined ? undefined : Object.assign(PassThrough.from([Buffer.from(input)]), { isTTY });
  const code = await run(argv, { stdout: capture('stdout'), stderr: capture('stderr'), cwd, stdin, env });
  return { code, ...written };
}
