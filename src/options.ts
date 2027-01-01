import type { CommentsMode } from './records.ts';
import type { Framework } from './types.ts';

export type { CommentsMode };

/** @inline */
export interface ScanOptions {
  /**
   * Glob patterns for the test files, relative to `root`. As in the runners, they match names that start with a dot
   * too. Without them, the test files are those the configs in the root and the folders below it run, or for node:test
   * and Bun those `node --test` and `bun test` run.
   */
  patterns?: string[];
  /**
   * The runner whose tests are listed. Without it, the one the project uses: whose package a package.json in the root
   * or below lists, whose config is there, or for node:test and Bun, used by a script or imported by a test file, else one a
   * package.json above the root lists. With none of them or
   * several, the scan throws a `TypeError` that names them.
   */
  framework?: Framework;
  /** The project root. Paths in the output are relative to it. Defaults to the current directory. */
  root?: string;
  /** Glob patterns to leave out, in addition to `node_modules` and `.git`. */
  ignore?: string[];
  /** The framework version whose rules apply, instead of the one read from the project. */
  frameworkVersion?: string;
  /** Which tests get the comments above them. Defaults to `non-active`. */
  comments?: CommentsMode;
  /**
   * One test or describe per case of a `.each` or `.for` table and per pass of a loop whose values the scan can work
   * out, each with the title the runner gives it. Defaults to `false`: one record per declaration.
   */
  expandCases?: boolean;
  /**
   * Additional package specifiers whose exports are read as this framework's test and assertion functions, such as
   * `['@nuxt/test-utils/playwright']` or `['@fast-check/jest']`.
   */
  testPackages?: string[];
  /**
   * Custom assertion helper names recognized in test bodies as runtime assertions, such as `['assertOrderFilled']`,
   * `['ordersPage.expectFilled']` or `['*.expectFilled']`.
   */
  assertionHelpers?: string[];
  /**
   * Stops the scan when it aborts: the scan checks it before it starts and between files, and then rejects with the
   * signal's `reason`, as `fetch` does.
   */
  signal?: AbortSignal;
}

/** @inline */
export interface DiscoverRunnersOptions {
  /** Only consider configs and manifests, for callers that inspect imports separately. */
  declaredOnly?: boolean;
  /** The project root. Defaults to the current directory. */
  root?: string;
  /** Glob patterns to leave out, in addition to `node_modules` and `.git`. */
  ignore?: string[];
}

/** @inline */
export interface WorkspaceScanOptions extends Omit<ScanOptions, 'framework' | 'frameworkVersion'> {
  /**
   * The runners to scan. Without it, every runner `discoverRunners()` finds under `root`.
   */
  frameworks?: Framework[];
}

/** @inline */
export interface ScanSourceOptions {
  code: string;
  /** Path of the file from the project root, used in the output and in ids. */
  relativeFilePath: string;
  framework: Framework;
  /** The framework version whose rules apply. The newest rules apply when it is missing. */
  frameworkVersion?: string | null;
  /** Which tests get the comments above them. Defaults to `non-active`. */
  comments?: CommentsMode;
  /**
   * One test or describe per case of a `.each` or `.for` table and per pass of a loop whose values the scan can work
   * out, each with the title the runner gives it. Defaults to `false`: one record per declaration.
   */
  expandCases?: boolean;
  /**
   * Additional package specifiers whose exports are read as this framework's test and assertion functions, such as
   * `['@nuxt/test-utils/playwright']` or `['@fast-check/jest']`.
   */
  testPackages?: string[];
  /**
   * Custom assertion helper names recognized in test bodies as runtime assertions, such as `['assertOrderFilled']`,
   * `['ordersPage.expectFilled']` or `['*.expectFilled']`.
   */
  assertionHelpers?: string[];
}

export const FRAMEWORKS: readonly Framework[] = [
  'playwright',
  'vitest',
  'jest',
  'mocha',
  'jasmine',
  'cypress',
  'webdriverio',
  'node',
  'bun',
];
const COMMENTS: readonly CommentsMode[] = ['all', 'non-active', 'none'];
// A prerelease and build metadata each appear once, so a long input can't make the match backtrack for long.
const VERSION = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** An invalid option, told apart from other errors so that the command line can show it as a usage error. */
export class OptionsError extends TypeError {}

export function invalid(option: string, expected: string): OptionsError {
  return new OptionsError(`${option} must be ${expected}.`);
}

export function checkObject(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid(name, 'an object');
  return value as Record<string, unknown>;
}

export function checkFramework(value: unknown, option: string): Framework {
  if (!FRAMEWORKS.includes(value as Framework)) {
    const names = FRAMEWORKS.map((name) => `"${name}"`);
    throw invalid(option, `${names.slice(0, -1).join(', ')} or ${names.at(-1) as string}`);
  }
  return value as Framework;
}

export function checkFrameworks(value: unknown, option: string): Framework[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalid(option, 'a non-empty array of framework names');
  }
  return [...new Set(value.map((item) => checkFramework(item, option)))];
}

export function checkComments(value: unknown, option: string): CommentsMode {
  if (value === undefined) return 'non-active';
  if (!COMMENTS.includes(value as CommentsMode)) throw invalid(option, '"all", "non-active" or "none"');
  return value as CommentsMode;
}

export function checkFlag(value: unknown, option: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw invalid(option, 'true or false');
  return value;
}

export function checkSignal(value: unknown, option: string): AbortSignal | null {
  if (value === undefined) return null;
  if (!(value instanceof AbortSignal)) throw invalid(option, 'an AbortSignal');
  return value;
}

export function checkVersion(value: unknown, option: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !VERSION.test(value)) throw invalid(option, 'a version such as "1.63.0"');
  return value.replace(/^v/, '');
}

export function checkString(value: unknown, option: string): string {
  if (typeof value !== 'string' || value === '') throw invalid(option, 'a non-empty string');
  return value;
}

export function checkStrings(value: unknown, option: string, required: boolean, kind = 'glob patterns'): string[] {
  if (value === undefined && !required) return [];
  if (
    !Array.isArray(value) ||
    (required && value.length === 0) ||
    !value.every((item) => typeof item === 'string' && item !== '')
  ) {
    throw invalid(option, required ? `a non-empty array of ${kind}` : `an array of ${kind}`);
  }
  return value as string[];
}

/** `[major, minor]` of a checked version, or null. */
export function majorMinor(version: string | null): [number, number] | null {
  const match = version === null ? null : VERSION.exec(version);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

/** The patch component when the checked version specifies one. */
export function patchVersion(version: string | null): number | undefined {
  const patch = VERSION.exec(version ?? '')?.[3];
  return patch === undefined ? undefined : Number(patch);
}

/** A path with `/` separators and without a leading `./`. */
export function toPosixPath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^(\.\/)+/, '');
}
