import { createWriteStream, openSync, renameSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { Readable, Writable } from 'node:stream';
import {
  buildAuditReport,
  evaluateAuditFailOn,
  evaluateDiffFailOn,
  formatAuditText,
  parseDiffFailOn,
} from './audit.ts';
import { readFailure } from './files.ts';
import { runHook } from './hook.ts';
import { DEFAULT_HOOK_FAIL_ON, initHooks, type HookTarget } from './hooks.ts';
import { resolvePackageManager, runCommands, type PackageManager } from './run-commands.ts';
import { checkFields, filterInventory, matcher, pickTestFields, type InventoryFilter } from './filter.ts';
import {
  writeInventory,
  writeInventoryLines,
  writeWorkspaceInventory,
  writeWorkspaceInventoryLines,
  type Output,
  type WorkspaceOutput,
} from './json.ts';
import { OptionsError, toPosixPath } from './options.ts';
import { explainFile, formatExplanation } from './explain.ts';
import { scan } from './scan.ts';
import type { Framework, Inventory, TestRecord, TestState, WorkspaceInventory } from './types.ts';
import { toolVersion } from './version.ts';
import { diffInventories, diffWorkspace } from './diff.ts';
import { formatDiffMarkdown } from './diff-markdown.ts';
import { diffGit, diffWorkspaceGit } from './git-diff.ts';
import { formatDiffSarif, formatSarif } from './sarif.ts';
import { scanWorkspace } from './workspace.ts';

type OutputStream = Pick<Writable, keyof NodeJS.EventEmitter | 'errored' | 'write'>;
type InputStream = Pick<Readable, typeof Symbol.asyncIterator> & { isTTY?: boolean };

export interface Io {
  stdout: OutputStream;
  stderr: Pick<Writable, 'write'>;
  cwd: string;
  /** Read for `--related -`, and for what an agent tells its hook. */
  stdin?: InputStream;
  /** Read for the project folder an agent names; without it, a hook looks in `cwd`. */
  env?: Record<string, string | undefined>;
}

export const HELP = `Usage: test-inventory [glob...] [options]
       test-inventory explain <file> [--framework <name>] [--root <dir>] [--ignore <glob>] [--format text|json]
       test-inventory audit [glob...] [--format text|json|sarif] [--fail-on <rules>] [--output file]
       test-inventory diff old.json new.json [--format json|markdown|sarif] [--fail-on <rules>] [--pretty] [--output file]
       test-inventory diff --git <baseRef> [headRef | --staged] [--all] [scan options] [--format json|markdown|sarif] [--fail-on <rules>]
       test-inventory init-hooks [--target claude|cursor|gemini|git|all] [--fail-on <rules>] [--dry-run]
       test-inventory hook <claude|cursor|gemini|git> [--root <dir>] [--fail-on <rules>]

Lists the tests in the matching files as JSON, read from the source code without running them. Without globs, the
test files are those the runner's configs in the root and the folders below it run, or for node:test and Bun those
node --test and bun test run.

Options:
  --framework <name>           playwright, vitest, jest, mocha, jasmine, cypress, webdriverio, node or bun
                               (default: the one the project uses)
  --all                        scan every test runner detected in the project and combine the output
  --pattern <glob>             select matching test files instead of reading runner configs; can be repeated
  --root <dir>                 project root; paths in the output are relative to it (default: current directory)
  --ignore <glob>              leave out matching files; can be repeated (node_modules is always left out)
  --framework-version <x.y.z>  apply the rules of this framework version instead of the one in the project
  --comments <mode>            comments above tests: all, non-active or none (default: non-active)
  --expand-cases               one record per case of a .each or .for table and per pass of a loop, with its title
  --test-package <name>        treat exports of this package as this framework's test and assertion functions; can be repeated
  --assertion-helper <name>    treat calls to this helper (name, obj.method or *.method) as runtime assertions; can be repeated
  --state <state>              keep tests in this state, such as skip or fixme; can be repeated
  --tag <tag>                  keep tests with this tag, such as @smoke; can be repeated
  --grep <regex>               keep tests whose full name matches, ignoring case
  --only                       keep tests that use .only, or are inside a describe that does
  --without-reason             keep non-active tests without a reason, excluding notLoaded
  --unconditional              keep tests whose state has no condition
  --related <file>             keep tests a change to this file can affect; can be repeated; - reads files, one per
                               line, from standard input, as git diff --name-only writes them
  --strict-related             with --related, keep only tests with resolved dependency edges (omit unfollowed fallbacks)
  --package-manager <name>     runner launcher for --format commands: npm, pnpm, yarn, bun or auto (default: npm)
  --fields <keys>              write only these keys of each test, separated by commas; id is always kept
  --format <format>            json, jsonl (one record per line), commands (a command line per config) or sarif
                               (SARIF 2.1.0 findings) (default: json)
  -o, --output <file>          write to a file instead of standard output
  --pretty                     indent the JSON
  -h, --help                   show this help
  -v, --version                show the version

Exit codes: 0 when the command finishes without triggered --fail-on gates; 1 when --fail-on matches at least one
finding; 2 for invalid arguments, an output that cannot be written, or a crash.

Examples:
  test-inventory "tests/**/*.spec.ts" --framework playwright --output inventory.json
  test-inventory audit
  git diff --name-only main | test-inventory --related - --format commands
  test-inventory diff --git origin/main --all --format markdown
  test-inventory init-hooks
`;

/** CLI names for the option names in the library's errors. */
const FLAGS: Record<string, string> = {
  'options.patterns': 'the glob patterns',
  'options.framework': '--framework',
  'options.frameworks': '--framework',
  'options.root': '--root',
  'options.ignore': '--ignore',
  'options.frameworkVersion': '--framework-version',
  'options.comments': '--comments',
  'options.testPackages': '--test-package',
  'options.assertionHelpers': '--assertion-helper',
  'options.baseRef': '--git',
  'options.headRef': '--git',
  'options.staged': '--staged',
  'options.packageManager': '--package-manager',
  'options.targets': '--target',
  'options.failOn': '--fail-on',
  'filter.states': '--state',
  'filter.tags': '--tag',
  'filter.grep': '--grep',
  'filter.related': '--related',
  'filter.strictRelated': '--strict-related',
  fields: '--fields',
};

const FORMATS = ['json', 'jsonl', 'commands', 'sarif'];

async function writeTo(stream: OutputStream, chunk: string): Promise<void> {
  if (stream.errored) throw stream.errored;
  if (!stream.write(chunk)) await once(stream, 'drain');
}

/**
 * Writes to standard output, or to a file through a temporary file next to it, renamed when complete, so that a
 * failed write leaves no partial file behind.
 */
async function writeOutput(
  io: Io,
  file: string | undefined,
  write: (output: OutputStream) => Promise<void>,
): Promise<void> {
  if (file === undefined) {
    await write(io.stdout);
    return;
  }
  const target = path.resolve(io.cwd, file);
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
  // Opening the file first reports a missing folder or a permission problem before any work is written.
  const output = createWriteStream('', { fd: openSync(temporary, 'w') });
  try {
    await write(output);
    output.end();
    await once(output, 'finish');
    renameSync(temporary, target);
  } catch (error) {
    output.destroy();
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** All of a stream's text, as `git diff --name-only` writes to it. */
async function text(stream: InputStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

const FINISHED = 0;
const GATED = 1;
const FAILED = 2;

async function runDiff(argv: string[], io: Io): Promise<number> {
  const fail = (message: string) => {
    io.stderr.write(`test-inventory diff: ${message}\nRun test-inventory diff --help for usage.\n`);
    return FAILED;
  };
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        git: { type: 'boolean' },
        staged: { type: 'boolean' },
        all: { type: 'boolean' },
        pattern: { type: 'string', multiple: true },
        framework: { type: 'string' },
        root: { type: 'string' },
        ignore: { type: 'string', multiple: true },
        'framework-version': { type: 'string' },
        comments: { type: 'string' },
        'expand-cases': { type: 'boolean' },
        'test-package': { type: 'string', multiple: true },
        'assertion-helper': { type: 'string', multiple: true },
        'fail-on': { type: 'string', multiple: true },
        format: { type: 'string' },
        pretty: { type: 'boolean' },
        output: { type: 'string', short: 'o' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    return fail((error as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout.write(
      `Usage: test-inventory diff old.json new.json [--format json|markdown|sarif] [--fail-on <rules>] [--pretty] [--output file]
       test-inventory diff --git <baseRef> [headRef | --staged] [--all] [--pattern <glob>] [--framework <name>] [--root <dir>] [--format json|markdown|sarif] [--fail-on <rules>] [--pretty] [--output file]

Compares complete JSON inventories (single-runner or --all workspace scans), or scans git revisions directly with --git (comparing <baseRef> against the working tree, the staged files with --staged, or [headRef]).
Use --fail-on any for regressions. Add incomplete to block comparisons with scan errors or uncertain file selection.
`,
    );
    return FINISHED;
  }
  const format = values.format ?? 'json';
  if (!['json', 'markdown', 'sarif'].includes(format)) return fail('--format must be json, markdown or sarif.');
  if (format === 'markdown' && values.pretty)
    return fail('--pretty indents JSON, so it does not go with --format markdown.');
  const failOnRules = values['fail-on']?.join(',');
  const hasScanOption =
    values.staged !== undefined ||
    values.all !== undefined ||
    values.pattern !== undefined ||
    values.framework !== undefined ||
    values.root !== undefined ||
    values.ignore !== undefined ||
    values['framework-version'] !== undefined ||
    values.comments !== undefined ||
    values['expand-cases'] !== undefined ||
    values['test-package'] !== undefined ||
    values['assertion-helper'] !== undefined;
  let result;
  let deletedFiles: string[] = [];
  if (values.git) {
    if (values.all && values.framework !== undefined) {
      return fail('--all scans every detected runner, so it does not go with --framework.');
    }
    if (values.all && values['framework-version'] !== undefined) {
      return fail('--all scans every detected runner, so it does not go with --framework-version.');
    }
    if (positionals.length < 1 || positionals.length > 2) {
      return fail('pass a base git ref, and optionally a head git ref: --git <baseRef> [headRef].');
    }
    try {
      // A mistake in the categories shows before the revisions are scanned.
      if (failOnRules !== undefined) parseDiffFailOn(failOnRules);
      if (values.all) {
        const gitResult = await diffWorkspaceGit({
          baseRef: positionals[0],
          headRef: positionals[1],
          staged: values.staged,
          patterns: values.pattern,
          root: path.resolve(io.cwd, values.root ?? '.'),
          ignore: values.ignore ?? [],
          comments: values.comments as 'all' | undefined,
          expandCases: values['expand-cases'],
          testPackages: values['test-package'],
          assertionHelpers: values['assertion-helper'],
        });
        result = gitResult.diff;
        deletedFiles = gitResult.deletedFiles;
      } else {
        const gitResult = await diffGit({
          baseRef: positionals[0],
          headRef: positionals[1],
          staged: values.staged,
          patterns: values.pattern,
          framework: values.framework as Framework | undefined,
          root: path.resolve(io.cwd, values.root ?? '.'),
          ignore: values.ignore ?? [],
          frameworkVersion: values['framework-version'],
          comments: values.comments as 'all' | undefined,
          expandCases: values['expand-cases'],
          testPackages: values['test-package'],
          assertionHelpers: values['assertion-helper'],
        });
        result = gitResult.diff;
        deletedFiles = gitResult.deletedFiles;
      }
    } catch (error) {
      if (error instanceof OptionsError) {
        return fail(error.message.replace(/^[\w.]+/, (name) => FLAGS[name]));
      }
      return fail((error as Error).message);
    }
  } else {
    if (hasScanOption) return fail('--staged and scan options such as --framework and --root require --git.');
    if (positionals.length !== 2) return fail('pass two inventory files: old.json new.json.');
    try {
      const inputs: (Inventory | WorkspaceInventory)[] = [];
      for (const file of positionals) {
        let content: string;
        try {
          content = await readFile(path.resolve(io.cwd, file), 'utf8');
        } catch (error) {
          return fail(`could not read ${file}: ${readFailure(error)}.`);
        }
        try {
          inputs.push(JSON.parse(content) as Inventory | WorkspaceInventory);
        } catch {
          return fail(`${file} is not a JSON inventory. Save a scan without --format jsonl.`);
        }
      }
      const isWorkspace = (value: unknown) =>
        typeof value === 'object' && value !== null && !Array.isArray(value) && 'inventories' in value;
      const firstIsWorkspace = isWorkspace(inputs[0]);
      const secondIsWorkspace = isWorkspace(inputs[1]);
      if (firstIsWorkspace !== secondIsWorkspace) {
        return fail(
          'both files must be the same kind: pass two single-runner inventories or two --all workspace inventories.',
        );
      }
      result = firstIsWorkspace
        ? diffWorkspace(inputs[0] as WorkspaceInventory, inputs[1] as WorkspaceInventory)
        : diffInventories(inputs[0] as Inventory, inputs[1] as Inventory);
      if (failOnRules !== undefined) parseDiffFailOn(failOnRules);
    } catch (error) {
      return fail((error as Error).message);
    }
  }
  const triggered = failOnRules !== undefined ? evaluateDiffFailOn(result, failOnRules, { deletedFiles }) : [];
  const quiet = () => undefined;
  io.stdout.on('error', quiet);
  try {
    await writeOutput(io, values.output, (output) =>
      writeTo(
        output,
        format === 'markdown'
          ? formatDiffMarkdown(result)
          : format === 'sarif'
            ? `${JSON.stringify(formatDiffSarif(result, { deletedFiles }), null, values.pretty ? 2 : undefined)}\n`
            : `${JSON.stringify(result, null, values.pretty ? 2 : undefined)}\n`,
      ),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPIPE') return triggered.length > 0 ? GATED : FINISHED;
    return fail(`could not write ${values.output ?? 'the output'}: ${readFailure(error)}.`);
  } finally {
    io.stdout.off('error', quiet);
  }
  if (triggered.length > 0) {
    io.stderr.write(`test-inventory diff: --fail-on triggered (${triggered.join(', ')}).\n`);
    return GATED;
  }
  return FINISHED;
}

async function runAudit(argv: string[], io: Io): Promise<number> {
  const fail = (message: string) => {
    io.stderr.write(`test-inventory audit: ${message}\nRun test-inventory audit --help for usage.\n`);
    return FAILED;
  };
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        pattern: { type: 'string', multiple: true },
        framework: { type: 'string', multiple: true },
        root: { type: 'string' },
        ignore: { type: 'string', multiple: true },
        'expand-cases': { type: 'boolean' },
        'test-package': { type: 'string', multiple: true },
        'assertion-helper': { type: 'string', multiple: true },
        'fail-on': { type: 'string', multiple: true },
        format: { type: 'string' },
        pretty: { type: 'boolean' },
        output: { type: 'string', short: 'o' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    return fail((error as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout.write(
      `Usage: test-inventory audit [glob...] [--pattern <glob>] [--framework <name>] [--root <dir>] [--format text|json|sarif] [--fail-on <rules>] [--pretty] [--output file]

Audits all detected test runners (or specified --framework runners) and uncollected test files on disk, reporting skipped tests, stray .only focus, vacuous or unawaited assertions, fixed sleeps and scanner errors.
`,
    );
    return FINISHED;
  }
  const format = values.format ?? 'text';
  if (!['text', 'json', 'sarif'].includes(format)) return fail('--format must be text, json or sarif.');
  if (format === 'text' && values.pretty) return fail('--pretty indents JSON, so it does not go with --format text.');
  const patterns = [...positionals, ...(values.pattern ?? [])];
  const root = path.resolve(io.cwd, values.root ?? '.');
  const failOnRules = values['fail-on']?.join(',');

  let workspace: WorkspaceInventory;
  let report;
  let triggered: string[] = [];
  try {
    workspace = await scanWorkspace({
      root,
      patterns: patterns.length > 0 ? patterns : undefined,
      frameworks: values.framework as Framework[] | undefined,
      ignore: values.ignore ?? [],
      expandCases: values['expand-cases'],
      testPackages: values['test-package'],
      assertionHelpers: values['assertion-helper'],
    });
    report = buildAuditReport(workspace, patterns.length === 0 ? root : undefined, values.ignore);
    if (failOnRules !== undefined) triggered = evaluateAuditFailOn(report, failOnRules);
  } catch (error) {
    if (error instanceof OptionsError) {
      return fail(error.message.replace(/^[\w.]+/, (name) => FLAGS[name]));
    }
    return fail((error as Error).message);
  }

  const quiet = () => undefined;
  io.stdout.on('error', quiet);
  try {
    await writeOutput(io, values.output, (output) =>
      writeTo(
        output,
        format === 'text'
          ? formatAuditText(report)
          : format === 'sarif'
            ? `${JSON.stringify(formatSarif(report), null, values.pretty ? 2 : undefined)}\n`
            : `${JSON.stringify(report, null, values.pretty ? 2 : undefined)}\n`,
      ),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPIPE') return triggered.length > 0 ? GATED : FINISHED;
    return fail(`could not write ${values.output ?? 'the output'}: ${readFailure(error)}.`);
  } finally {
    io.stdout.off('error', quiet);
  }

  if (triggered.length > 0) {
    io.stderr.write(`test-inventory audit: --fail-on triggered (${triggered.join(', ')}).\n`);
    return GATED;
  }
  return FINISHED;
}

function runInitHooks(argv: string[], io: Io): number {
  const fail = (message: string) => {
    io.stderr.write(`test-inventory init-hooks: ${message}\nRun test-inventory init-hooks --help for usage.\n`);
    return FAILED;
  };
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      strict: true,
      options: {
        target: { type: 'string', multiple: true },
        root: { type: 'string' },
        'fail-on': { type: 'string', multiple: true },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    return fail((error as Error).message);
  }
  const { values } = parsed;
  if (values.help) {
    io.stdout.write(
      `Usage: test-inventory init-hooks [--target claude|cursor|gemini|git|all] [--root <dir>] [--fail-on <rules>] [--dry-run]

Installs hooks that run test-inventory hook when an AI agent (Claude Code, Cursor, Gemini CLI) finishes an answer or is about to run a git command, and before a git commit. Hooks from an earlier version are replaced; others are kept.
`,
    );
    return FINISHED;
  }
  const root = path.resolve(io.cwd, values.root ?? '.');
  const rawTargets = values.target
    ?.flatMap((item) => item.split(','))
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const targets = rawTargets?.includes('all')
    ? (['claude', 'cursor', 'gemini', 'git'] as HookTarget[])
    : (rawTargets as HookTarget[] | undefined);
  const failOn = values['fail-on']?.join(',');

  try {
    const result = initHooks({
      root,
      targets: targets && targets.length > 0 ? targets : undefined,
      failOn,
      dryRun: values['dry-run'],
    });
    const prefix = values['dry-run'] ? '[dry-run] ' : '';
    for (const file of result.files) {
      io.stdout.write(`${prefix}${file.target}: ${file.relativeFilePath} (${file.status})\n`);
    }
    return FINISHED;
  } catch (error) {
    if (error instanceof OptionsError) {
      return fail(error.message.replace(/^[\w.]+/, (name) => FLAGS[name]));
    }
    return fail((error as Error).message);
  }
}

const HOOK_TARGETS: readonly string[] = ['claude', 'cursor', 'gemini', 'git'] satisfies HookTarget[];
/** Where each agent says its project is, as it may run hooks in the folder it last worked in. */
const PROJECT_FOLDERS: Record<HookTarget, string[]> = {
  claude: ['CLAUDE_PROJECT_DIR'],
  cursor: ['CURSOR_PROJECT_DIR', 'CLAUDE_PROJECT_DIR'],
  gemini: ['GEMINI_PROJECT_DIR'],
  git: [],
};

/** The project's folder as an agent's hook input gives it, for one that sets no variable. */
function projectOfInput(input: string): string | undefined {
  try {
    const { workspace_roots: roots, cwd } = JSON.parse(input) as Record<string, unknown>;
    // The agent may have gone into a folder below the project.
    return [Array.isArray(roots) ? (roots[0] as unknown) : undefined, cwd].find(
      (folder): folder is string => typeof folder === 'string' && folder !== '',
    );
  } catch {
    return undefined;
  }
}

async function runHookCommand(argv: string[], io: Io): Promise<number> {
  const target = argv[0] as HookTarget;
  // An agent takes exit code 2 as an order to go on working, which a mistake in the command must not give.
  const failed = target === 'git' || !HOOK_TARGETS.includes(target) ? FAILED : GATED;
  const fail = (message: string) => {
    io.stderr.write(`test-inventory hook: ${message}\nRun test-inventory hook --help for usage.\n`);
    return failed;
  };
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        root: { type: 'string' },
        'fail-on': { type: 'string', multiple: true },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    return fail((error as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout.write(
      `Usage: test-inventory hook <claude|cursor|gemini|git> [--root <dir>] [--fail-on <rules>]

Run by the hooks that init-hooks installs. For an agent, compares the working copy with the start of its session and sends each new finding back once, in the form that agent reads; before a shell command runs, refuses a git commit that skips the hooks with --no-verify. For git, compares the staged files with the last commit, and exits with 1 to refuse the commit.
`,
    );
    return FINISHED;
  }
  if (positionals.length !== 1 || !HOOK_TARGETS.includes(positionals[0])) {
    return fail(`pass what runs the hook: ${HOOK_TARGETS.join(', ')}.`);
  }
  try {
    const input = target === 'git' || !io.stdin || io.stdin.isTTY ? '' : await text(io.stdin);
    const project =
      PROJECT_FOLDERS[target].map((name) => io.env?.[name]).find((folder) => folder) ?? projectOfInput(input);
    const root = path.resolve(io.cwd, project ?? '.', values.root ?? '.');
    const failOn = values['fail-on']?.join(',') ?? DEFAULT_HOOK_FAIL_ON;
    const answer = await runHook({ target, root, failOn, input });
    if (answer.stdout) await writeTo(io.stdout, answer.stdout);
    if (answer.stderr) io.stderr.write(answer.stderr);
    return answer.exitCode;
  } catch (error) {
    return fail((error as Error).message);
  }
}

async function runExplain(argv: string[], io: Io): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        framework: { type: 'string', multiple: true },
        ignore: { type: 'string', multiple: true },
        format: { type: 'string', default: 'text' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help) {
      await writeTo(
        io.stdout,
        'Usage: test-inventory explain <file> [--root <dir>] [--framework <name>] [--ignore <glob>] [--format text|json]\n',
      );
      return FINISHED;
    }
    if (positionals.length !== 1 || !['text', 'json'].includes(values.format))
      throw new OptionsError('Pass one file and use --format text or json.');
    const result = await explainFile(positionals[0], {
      root: path.resolve(io.cwd, values.root ?? '.'),
      frameworks: values.framework as Framework[] | undefined,
      ignore: values.ignore,
    });
    await writeTo(io.stdout, values.format === 'json' ? JSON.stringify(result) + '\n' : formatExplanation(result));
    return FINISHED;
  } catch (error) {
    io.stderr.write(`test-inventory explain: ${(error as Error).message}\n`);
    return FAILED;
  }
}

/** Runs the command line with the given arguments and streams. Resolves to the exit code. */
export async function run(argv: string[], io: Io): Promise<number> {
  if (argv[0] === 'explain') return runExplain(argv.slice(1), io);
  if (argv[0] === 'diff') return runDiff(argv.slice(1), io);
  if (argv[0] === 'audit') return runAudit(argv.slice(1), io);
  if (argv[0] === 'init-hooks') return runInitHooks(argv.slice(1), io);
  if (argv[0] === 'hook') return runHookCommand(argv.slice(1), io);
  const fail = (message: string) => {
    io.stderr.write(`test-inventory: ${message}\nRun test-inventory --help for usage.\n`);
    return FAILED;
  };
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        framework: { type: 'string' },
        all: { type: 'boolean' },
        pattern: { type: 'string', multiple: true },
        root: { type: 'string' },
        ignore: { type: 'string', multiple: true },
        'framework-version': { type: 'string' },
        comments: { type: 'string' },
        'expand-cases': { type: 'boolean' },
        'test-package': { type: 'string', multiple: true },
        'assertion-helper': { type: 'string', multiple: true },
        state: { type: 'string', multiple: true },
        tag: { type: 'string', multiple: true },
        grep: { type: 'string' },
        only: { type: 'boolean' },
        'without-reason': { type: 'boolean' },
        unconditional: { type: 'boolean' },
        related: { type: 'string', multiple: true },
        'strict-related': { type: 'boolean' },
        'package-manager': { type: 'string' },
        fields: { type: 'string' },
        format: { type: 'string' },
        output: { type: 'string', short: 'o' },
        pretty: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (error) {
    return fail((error as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout.write(HELP);
    return FINISHED;
  }
  if (values.version) {
    io.stdout.write(`${toolVersion}\n`);
    return FINISHED;
  }
  const format = values.format ?? 'json';
  if (!FORMATS.includes(format)) return fail('--format must be json, jsonl, commands or sarif.');
  if (!['json', 'sarif'].includes(format) && values.pretty)
    return fail(`--pretty indents JSON, so it does not go with --format ${format}.`);
  if ((format === 'commands' || format === 'sarif') && values.fields !== undefined) {
    return fail(`--fields picks keys of the JSON records, so it does not go with --format ${format}.`);
  }
  if (values.all && values.framework !== undefined) {
    return fail('--all scans every detected runner, so it does not go with --framework.');
  }
  if (values.all && values['framework-version'] !== undefined) {
    return fail('--all scans every detected runner, so it does not go with --framework-version.');
  }
  const filter: InventoryFilter = {
    states: values.state as TestState[] | undefined,
    tags: values.tag,
    grep: values.grep,
    only: values.only,
    withoutReason: values['without-reason'],
    unconditional: values.unconditional,
    strictRelated: values['strict-related'],
  };
  const root = path.resolve(io.cwd, values.root ?? '.');
  if (values.related) {
    const read = values.related.includes('-') && io.stdin ? await text(io.stdin) : '';
    const named = [
      ...values.related.filter((file) => file !== '-'),
      ...read.split(/\r?\n/).filter((line) => line.trim()),
    ];
    // Paths from the current folder, as git writes them there, to the root the output's paths start from.
    filter.related = named.map((file) => toPosixPath(path.relative(root, path.resolve(io.cwd, file.trim()))));
  }
  const fields = values.fields?.split(',').map((field) => field.trim()) as (keyof TestRecord)[] | undefined;
  const patterns = [...positionals, ...(values.pattern ?? [])];

  let result: Output | WorkspaceOutput;
  let scanned: Inventory | WorkspaceInventory;
  let packageManager: Exclude<PackageManager, 'auto'>;
  try {
    packageManager = resolvePackageManager({
      packageManager: values['package-manager'] as PackageManager | undefined,
      root,
    });
    // Checked before the scan, so a mistyped state or key doesn't wait for every file to be read.
    matcher(filter);
    if (fields !== undefined) checkFields(fields);
    if (values.all) {
      const workspace = await scanWorkspace({
        patterns: patterns.length > 0 ? patterns : undefined,
        root,
        ignore: values.ignore ?? [],
        comments: values.comments as 'all' | undefined,
        expandCases: values['expand-cases'],
        testPackages: values['test-package'],
        assertionHelpers: values['assertion-helper'],
      });
      scanned = workspace;
      const filtered = filterInventory(workspace, filter);
      result = fields === undefined ? filtered : pickTestFields(filtered, fields);
    } else {
      const inventory = await scan({
        patterns: patterns.length > 0 ? patterns : undefined,
        framework: values.framework as Framework | undefined,
        root,
        ignore: values.ignore ?? [],
        frameworkVersion: values['framework-version'],
        comments: values.comments as 'all' | undefined,
        expandCases: values['expand-cases'],
        testPackages: values['test-package'],
        assertionHelpers: values['assertion-helper'],
      });
      scanned = inventory;
      const filtered = filterInventory(inventory, filter);
      result = fields === undefined ? filtered : pickTestFields(filtered, fields);
    }
  } catch (error) {
    if (error instanceof OptionsError) {
      return fail(error.message.replace(/^[\w.]+/, (name) => FLAGS[name]));
    }
    io.stderr.write(
      `test-inventory: unexpected error: ${error instanceof Error ? String(error.stack) : String(error)}\n`,
    );
    return FAILED;
  }
  if ('inventories' in scanned) {
    if (scanned.frameworks.length === 0) {
      io.stderr.write('test-inventory: no supported test runner was detected in the root.\n');
    } else {
      for (const inv of scanned.inventories) {
        const unmatched = inv.diagnostics.find((diagnostic) => diagnostic.code === 'no-files-matched');
        if (unmatched) {
          io.stderr.write(
            `test-inventory (${inv.framework}): ${unmatched.message[0].toLowerCase()}${unmatched.message.slice(1)}\n`,
          );
        }
      }
    }
  } else {
    const unmatched = scanned.diagnostics.find((diagnostic) => diagnostic.code === 'no-files-matched');
    if (unmatched) {
      io.stderr.write(`test-inventory: ${unmatched.message[0].toLowerCase()}${unmatched.message.slice(1)}\n`);
    }
  }
  // A reader that stops early, as `| head` does, closes the pipe: an EPIPE error, which ends the output quietly.
  const quiet = () => undefined;
  io.stdout.on('error', quiet);
  try {
    await writeOutput(io, values.output, async (output) => {
      const write = (chunk: string) => writeTo(output, chunk);
      if (format === 'commands') {
        // A caveat is a shell comment, so the output still runs as a script.
        for (const item of runCommands(result as Inventory | WorkspaceInventory, { packageManager })) {
          await write(`${item.caveat === null ? '' : `# ${item.caveat}\n`}${item.command}\n`);
        }
      } else if (format === 'jsonl') {
        if ('inventories' in result) {
          await writeWorkspaceInventoryLines(result, write);
        } else {
          await writeInventoryLines(result, write);
        }
      } else if (format === 'sarif') {
        await write(
          `${JSON.stringify(formatSarif(result as Inventory | WorkspaceInventory), null, values.pretty ? 2 : undefined)}\n`,
        );
      } else if ('inventories' in result) {
        await writeWorkspaceInventory(result, values.pretty === true, write);
        await write('\n');
      } else {
        await writeInventory(result, values.pretty === true, write);
        await write('\n');
      }
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPIPE') return FINISHED;
    const where = values.output ?? 'the output';
    io.stderr.write(`test-inventory: could not write ${where}: ${readFailure(error)}.\n`);
    return FAILED;
  } finally {
    io.stdout.off('error', quiet);
  }
  return FINISHED;
}
