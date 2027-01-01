import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Placement } from './config-runs.ts';
import { settingAt } from './config.ts';
import { declares } from './framework-version.ts';
import { checkObject, checkString, checkStrings, checkFrameworks, OptionsError, toPosixPath } from './options.ts';
import { scanProject } from './scan.ts';
import type { Framework } from './types.ts';
import { discoverRunners } from './workspace.ts';

export interface ExplainOptions {
  root?: string;
  frameworks?: Framework[];
  ignore?: string[];
}

export interface RunnerSelection {
  framework: Framework;
  status: 'collected' | 'excluded' | 'unknown' | 'ignored';
  config: string | null;
  lineStart: number | null;
  rule: string | null;
  declarations: number | null;
  reason: string;
  next: string;
}

export interface FileExplanation {
  relativeFilePath: string;
  runners: RunnerSelection[];
  status: 'missing' | 'no-runner' | 'inspected';
}

const KEYS: Record<Framework, string[]> = {
  node: [],
  vitest: ['test.include', 'test.exclude', 'test.projects'],
  jest: ['testMatch', 'testRegex', 'testPathIgnorePatterns'],
  playwright: ['testMatch', 'testIgnore', 'testDir'],
  cypress: ['e2e.specPattern', 'component.specPattern'],
  bun: ['test.root'],
  mocha: ['spec', 'ignore'],
  webdriverio: ['specs', 'exclude'],
  jasmine: ['spec_files'],
};

function ruleOf(framework: Framework, placement: Placement) {
  const settings = placement.settings ?? placement.config?.settings;
  const rules: string[] = [];
  let lineStart: number | null = null;
  if (settings)
    for (const key of KEYS[framework]) {
      const setting = settingAt(settings, key.split('.'));
      if (!setting || setting.kind === 'unknown') continue;
      if (
        setting.kind === 'list' &&
        setting.where &&
        setting.where.frame.relativeFilePath === placement.config?.record.relativeFilePath
      )
        lineStart ??= setting.where.frame.parsed.source.position(setting.where.node.start).line;
      const strings = (setting.kind === 'list' ? setting.items : [setting]).flatMap((item) =>
        item.kind === 'value' && typeof item.value === 'string' && !path.isAbsolute(item.value) ? [item.value] : [],
      );
      if (strings.length) rules.push(`${key} = ${JSON.stringify(strings)}`);
    }
  return { lineStart, rule: rules.join(', ') || null };
}

function nodeManifest(root: string, file: string): string | null {
  for (let folder = path.dirname(path.join(root, file)); ; folder = path.dirname(folder)) {
    const manifest = path.join(folder, 'package.json');
    if (declares(manifest, 'node')) return toPosixPath(path.relative(root, manifest));
    if (folder === root) return null;
  }
}

async function inspect(root: string, file: string, framework: Framework, ignore: string[]): Promise<RunnerSelection> {
  const target: { file: string; placement?: Placement } = { file };
  const inventory = await scanProject({ root, framework, ignore }, target);
  const placement = target.placement;
  if (!placement)
    return {
      framework,
      status: 'ignored',
      config: null,
      lineStart: null,
      rule: null,
      declarations: null,
      reason: 'The scan skipped this path.',
      next: 'Check ignore patterns and the file extension.',
    };
  const config = placement.config?.record.relativeFilePath ?? (framework === 'node' ? nodeManifest(root, file) : null);
  const problem = inventory.diagnostics.find((d) => d.code === 'config-value-unknown');
  const evidence = ruleOf(framework, placement);
  const status = placement.runs === null ? 'unknown' : placement.runs === false ? 'excluded' : 'collected';
  const unread = inventory.diagnostics.some(
    (d) => d.relativeFilePath === file && (d.code === 'parse-error' || d.code === 'read-error'),
  );
  const declarations = unread ? null : inventory.tests.length;
  if (status === 'unknown')
    return {
      framework,
      status,
      config: problem?.relativeFilePath ?? config,
      lineStart: problem?.lineStart ?? null,
      rule: null,
      declarations,
      reason: problem?.message ?? 'No readable selection rule was found.',
      next: 'Check the runner configuration. An explicit scan can inspect declarations without proving selection.',
    };
  const rule = evidence.rule ?? (config ? 'Runner configuration' : 'Runner defaults');
  return {
    framework,
    status,
    config,
    lineStart: evidence.lineStart,
    rule,
    declarations,
    reason: status === 'collected' ? 'The runner selects this path.' : 'The runner does not select this path.',
    next:
      status === 'excluded'
        ? 'Check include and exclude patterns and the test directory.'
        : 'Check scan diagnostics and any filters applied at runtime.',
  };
}

/** Explains automatic file selection without running project code. */
export async function explainFile(file: string, options: ExplainOptions = {}): Promise<FileExplanation> {
  const checked = checkObject(options, 'options');
  const root = path.resolve(checked.root === undefined ? process.cwd() : checkString(checked.root, 'options.root'));
  const ignore = checkStrings(checked.ignore, 'options.ignore', false);
  const absolute = path.resolve(root, checkString(file, 'file'));
  const relativeFilePath = toPosixPath(path.relative(root, absolute));
  const outside = (relative: string) => path.isAbsolute(relative) || relative === '..' || relative.startsWith('../');
  if (
    outside(relativeFilePath) ||
    (existsSync(absolute) && outside(toPosixPath(path.relative(realpathSync(root), realpathSync(absolute)))))
  )
    throw new OptionsError('Choose a file inside the project root.');
  if (!existsSync(absolute) || !statSync(absolute).isFile())
    return { relativeFilePath, status: 'missing', runners: [] };
  const frameworks =
    checked.frameworks === undefined
      ? discoverRunners({ root, ignore })
      : checkFrameworks(checked.frameworks, 'options.frameworks');
  const runners: RunnerSelection[] = [];
  for (const framework of frameworks) runners.push(await inspect(root, relativeFilePath, framework, ignore));
  return { relativeFilePath, status: runners.length ? 'inspected' : 'no-runner', runners };
}

export function formatExplanation(result: FileExplanation): string {
  const lines = [result.relativeFilePath];
  if (result.status === 'missing') lines.push('File missing. Check the path relative to the project root.');
  if (result.status === 'no-runner') lines.push('No runner found. Specify --framework to inspect the file.');
  for (const item of result.runners) {
    lines.push(`${item.framework} — ${item.status}`);
    if (item.config) lines.push(`  Config    ${item.config}${item.lineStart ? `:${item.lineStart}` : ''}`);
    if (item.rule) lines.push(`  Rules     ${item.rule}`);
    lines.push(`  Reason    ${item.reason}`);
    if (item.declarations !== null) lines.push(`  Declarations    ${item.declarations}`);
    lines.push(`  Next      ${item.next}`);
  }
  return lines.join('\n') + '\n';
}
