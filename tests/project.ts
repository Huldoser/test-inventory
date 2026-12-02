import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { onTestFinished } from 'vitest';

/**
 * Files the scan reads in the folders above its root, as a monorepo package's may be there. One above the temporary
 * folder, as a stray `package.json` in `$TMPDIR`, would change what the tests find.
 */
const READ_ABOVE_ROOT = [
  'package.json',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'bun.lock',
  'node_modules',
  'tsconfig.json',
  'tsconfig.base.json',
  '.node-version',
  '.nvmrc',
  '.bun-version',
];

let base: string | undefined;

/** The system's temporary folder, or when one of those files is in it or above it, `/tmp` or `/var/tmp`. */
function temporaryBase(): string {
  if (base !== undefined) return base;
  const found: string[] = [];
  for (const folder of [tmpdir(), ...(process.platform === 'win32' ? [] : ['/tmp', '/var/tmp'])]) {
    if (!existsSync(folder)) continue;
    const file = fileAbove(path.resolve(folder));
    if (file === null) return (base = folder);
    found.push(file);
  }
  throw new Error(
    `The test projects need a temporary folder with no ${found.join(' or ')} above it; set TMPDIR to one.`,
  );
}

function fileAbove(folder: string): string | null {
  for (let above = folder; ; above = path.dirname(above)) {
    const file = READ_ABOVE_ROOT.map((name) => path.join(above, name)).find((name) => existsSync(name));
    if (file !== undefined) return file;
    if (path.dirname(above) === above) return null;
  }
}

/** Makes a new temporary folder, named from `prefix`, that has none of the files the scan reads above its root. */
export function temporaryFolder(prefix: string): string {
  return mkdtempSync(path.join(temporaryBase(), prefix));
}

/** Writes files into a new temporary directory that is removed when the test finishes. */
export function project(files: Record<string, string>): string {
  const root = temporaryFolder('test-inventory-');
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

export const PLAYWRIGHT_PACKAGE = JSON.stringify({ devDependencies: { '@playwright/test': '1.63.0' } });
export const VITEST_PACKAGE = JSON.stringify({ devDependencies: { vitest: '5.0.3' } });
