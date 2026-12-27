import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { readFailure } from './files.ts';
import { runnerCommands, type RunnerCommand, type ScriptRunner } from './node-scripts.ts';
import { readYaml } from './yaml.ts';

interface Block {
  value: string;
  lines: string[];
}

/** Reads one level of a block mapping. Nested mappings and scalar bodies belong to their own key. */
function fields(lines: string[]): Map<string, Block> {
  const found = new Map<string, Block>();
  const indent = lines[0]?.search(/\S/);
  let current: Block | undefined;
  for (const line of lines) {
    const at = line.search(/\S/);
    if (at > indent || (at === indent && /^\s*- /.test(line))) {
      current?.lines.push(line);
      continue;
    }
    current = undefined;
    const entry = /^(["']?)([\w.-]+)\1:(?:\s+(.*))?$/.exec(line.trim());
    if (at === indent && entry) {
      current = { value: entry.at(3) ?? '', lines: [] };
      found.set(entry[2], current);
    }
  }
  return found;
}

function mapping(block?: Block): Map<string, Block> {
  return fields(block && (!block.value || block.value.startsWith('#')) ? block.lines : []);
}

/** Split a block sequence into its step mappings, retaining indentation of the first key after each dash. */
function steps(block?: Block): Map<string, Block>[] {
  const items: string[][] = [];
  const lines = block?.lines ?? [];
  const indent = lines[0]?.search(/\S/);
  for (const line of lines) {
    const match = /^( *)-( +|$)/.exec(line);
    if (match?.[1].length === indent) {
      const first = line.slice(match[0].length);
      items.push(first ? [' '.repeat(match[0].length) + first] : []);
    } else items.at(-1)?.push(line);
  }
  return items.map(fields);
}

/** A step scalar. An unreadable working directory stays unknown instead of falling back to the root. */
function scalar(block: Block): string | null {
  if (/^[|>][-+]?\s*(?:#.*)?$/.test(block.value)) {
    return block.lines.map((line) => line.trim()).join(block.value.startsWith('|') ? '\n' : ' ');
  }
  try {
    const value = readYaml('value: ' + [block.value, ...block.lines.map((line) => line.trim())].join(' '));
    const item = (value as Record<string, unknown>).value;
    return typeof item === 'string' ? item : null;
  } catch {
    return null;
  }
}

function defaults(record: Map<string, Block>): Map<string, Block> {
  return mapping(mapping(record.get('defaults')).get('run'));
}

function disabled(record: Map<string, Block>): boolean {
  const value = record.get('if')?.value;
  return value !== undefined && /^(?:false|\$\{\{\s*false\s*\}\})\s*(?:#.*)?$/i.test(value);
}

function parseWorkflow(text: string) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() && !line.trimStart().startsWith('#'));
  return fields(lines);
}

function* runSteps(workflow: Map<string, Block>) {
  const global = defaults(workflow);
  for (const job of mapping(workflow.get('jobs')).values()) {
    const record = mapping(job);
    if (disabled(record)) continue;
    const local = defaults(record);
    let ownCheckout = true;
    for (const step of steps(record.get('steps'))) {
      if (disabled(step)) continue;
      const uses = step.get('uses');
      if (uses && /^actions\/checkout@/i.test(scalar(uses) ?? '')) {
        const options = mapping(step.get('with'));
        // Another repository, revision or destination cannot establish collection from the scanned checkout.
        ownCheckout = !['repository', 'ref', 'path'].some((key) => options.has(key)) && !step.get('with')?.value;
      }
      const shell = step.get('shell') ?? local.get('shell') ?? global.get('shell');
      const interpreter = shell ? scalar(shell) : 'bash';
      if (!ownCheckout || (interpreter !== 'bash' && interpreter !== 'sh')) continue;
      const run = step.get('run');
      if (!run) continue;
      const script = scalar(run);
      if (!script) continue;
      const directory =
        step.get('working-directory') ?? local.get('working-directory') ?? global.get('working-directory');
      yield { script, bash: interpreter === 'bash', directory: directory ? scalar(directory) : '.' };
    }
  }
}

/** A missing literal path cannot run; a link or path outside the checkout leaves the selection unknown. */
function local(root: string, file: string): 'present' | 'missing' | 'unknown' {
  const relative = path.relative(root, file);
  if (relative.split(path.sep).includes('..') || path.isAbsolute(relative)) return 'unknown';
  if (!statSync(file, { throwIfNoEntry: false })) return 'missing';
  return path.relative(realpathSync(root), realpathSync(file)) === relative ? 'present' : 'unknown';
}

export interface WorkflowCommand {
  manifest: string;
  folder: string;
  command: RunnerCommand;
}

/** Direct shell commands can share a working directory across lines. Shell data and compound programs are opaque. */
function directScript(script: string): string | null {
  // Match whole shell words so a quoted, escaped or mid-word hash stays part of its argument.
  const tokens = /#[^\n]*|<<|(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s'"\\;&|<])+|&&|\|\||[^\s]|\n/g;
  const parts: string[] = [];
  for (const [word] of script.matchAll(tokens)) {
    if (word.startsWith('#')) continue;
    const startsCommand = parts.length === 0 || ['&&', '||', '|', ';'].includes(parts[parts.length - 1]);
    if (word === '\n') {
      if (!startsCommand) parts.push(';');
    } else {
      if (word === '<<' || (startsCommand && /^(?:if|for|while|case|function)$/.test(word))) return null;
      parts.push(word.replaceAll(/\\\r?\n/g, ''));
    }
  }
  return parts.join(' ');
}

/** Bind only declared string inputs with literal path words. Other expressions keep discovery uncertain. */
function callSteps(workflow: Map<string, Block>, callers: (Map<string, Block> | null)[]) {
  const triggers = mapping(workflow.get('on'));
  const inputs = mapping(mapping(triggers.get('workflow_call')).get('inputs'));
  const steps = [...runSteps(workflow)];
  if (!inputs.size || !callers.length) return steps;
  const bound = callers.flatMap((caller) => {
    if (!caller) return steps;
    const bind = (text: string) =>
      text.replace(/\$\{\{\s*inputs\.([\w-]+)\s*\}\}/g, (expression: string, key: string) => {
        const declaration = mapping(inputs.get(key));
        const block = caller.get(key) ?? declaration.get('default');
        const value = block && scalar(block);
        const type = declaration.get('type');
        return type && scalar(type) === 'string' && value && /^[\w./-]+$/.test(value) ? value : expression;
      });
    return steps.map(({ script, directory, bash }) => ({
      script: bind(script),
      directory: directory && bind(directory),
      bash,
    }));
  });
  return triggers.size === 1 ? bound : [...steps, ...bound];
}

/** Only explicit config selections contribute a route. A plain runner call leaves normal discovery alone. */
export function workflowCommands(
  root: string,
  runner: ScriptRunner,
  unreadable: (file: string, message: string) => void,
): WorkflowCommand[] {
  const folder = path.join(root, '.github', 'workflows');
  const result: WorkflowCommand[] = [];
  let source = folder;
  try {
    if (local(root, folder) !== 'present' || !statSync(folder).isDirectory()) return result;
    const names = readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    const workflows = new Map<string, Map<string, Block>>();
    const callers = new Map<string, (Map<string, Block> | null)[]>();
    for (const name of names) {
      source = path.join(folder, name);
      let workflow: Map<string, Block>;
      try {
        workflow = parseWorkflow(readFileSync(source, 'utf8'));
      } catch (error) {
        unreadable(source, `The workflow configs could not be checked: ${readFailure(error)}.`);
        continue;
      }
      workflows.set(name, workflow);
      for (const job of mapping(workflow.get('jobs')).values()) {
        const record = mapping(job);
        const uses = record.get('uses');
        if (!uses || disabled(record)) continue;
        const target = /^[.$]\/\.github\/workflows\/([^/@]+\.ya?ml)$/.exec(scalar(uses) ?? '');
        if (!target) continue;
        const calls = callers.get(target[1]) ?? [];
        const options = record.get('with');
        calls.push(options?.value && !options.value.startsWith('#') ? null : mapping(options));
        callers.set(target[1], calls);
      }
    }
    for (const [name, workflow] of workflows) {
      source = path.join(folder, name);
      for (const { script, directory, bash } of callSteps(workflow, callers.get(name) ?? [])) {
        const direct = directScript(script);
        if (direct === null) continue;
        const cwd = path.resolve(root, directory ?? '.');
        const cwdState = directory !== null && /^[\p{L}\p{N}_ ./-]+$/u.test(directory) ? local(root, cwd) : 'unknown';
        if (cwdState === 'missing') continue;
        const commands = runnerCommands(
          direct,
          runner,
          (dir) => {
            const state = local(root, path.resolve(cwd, dir));
            return state === 'unknown' ? null : state === 'present';
          },
          bash ? 'bash' : 'sh',
        );
        for (const command of commands) {
          if (command.config === null && !command.unreadable) continue;
          const launch = path.resolve(cwd, command.cwd ?? '.');
          const base = runner === 'vitest' || runner === 'cypress' ? path.resolve(launch, command.root ?? '.') : launch;
          if (!command.unreadable && cwdState === 'present') {
            const locations = [local(root, base), local(root, path.resolve(base, command.config as string))];
            if (locations.includes('missing') && !locations.includes('unknown')) continue;
            command.unreadable = locations.includes('unknown');
          } else command.unreadable = true;
          result.push({ manifest: source, folder: cwd, command });
        }
      }
    }
  } catch (error) {
    unreadable(source, `The workflow configs could not be checked: ${readFailure(error)}.`);
  }
  return result;
}

/** What a workflow does with the tests. */
export interface WorkflowTests {
  /** The text of each step that runs tests, those switched off included. */
  steps: string[];
  /** How many jobs, and steps that run tests, may fail without failing the run. */
  tolerant: number;
  /** How many jobs and steps are switched off with `if: false`. */
  disabled: number;
}

const TEST_SCRIPT = String.raw`(?:[\w.-]+[:-])?(?:test|tests|e2e|unit|integration|coverage)(?:[:-][\w:.-]+)?|t`;
const TEST_RUNNER = String.raw`vitest|jest|mocha|jasmine|wdio|playwright\s+test|cypress\s+run|ava|c8|nyc`;
/** A package's script, a runner started by itself or through a package manager, or `node --test`. */
const RUNS_TESTS = [
  new RegExp(
    String.raw`(?:^|[\s;&|(])(?:npm|pnpm|yarn|bun|npx|pnpx|bunx|turbo|nx|make|just|task)(?!\s+(?:i|ci|install|add|remove|publish)\s)[^\n;&|]*?\s(?:${TEST_SCRIPT}|${TEST_RUNNER})(?=$|[\s;&|)])`,
  ),
  new RegExp(
    String.raw`(?:^|[\n;&|(])\s*(?:\w+=\S*\s+)*(?:\S*/)?(?:${TEST_RUNNER}|node\s[^\n;&|]*--test)(?=$|[\s;&|)])`,
  ),
];

function toleratesFailure(record: Map<string, Block>): boolean {
  return /^(?:true|\$\{\{\s*true\s*\}\})\s*(?:#.*)?$/i.test(record.get('continue-on-error')?.value ?? '');
}

/** The steps of a workflow that run tests, and how far its jobs and steps may be skipped or fail. */
export function workflowTests(text: string): WorkflowTests {
  const found: WorkflowTests = { steps: [], tolerant: 0, disabled: 0 };
  for (const job of mapping(parseWorkflow(text).get('jobs')).values()) {
    const record = mapping(job);
    if (toleratesFailure(record)) found.tolerant += 1;
    if (disabled(record)) found.disabled += 1;
    for (const step of steps(record.get('steps'))) {
      if (disabled(step)) found.disabled += 1;
      const run = step.get('run');
      // A value the reader can't tell the text of is looked through as it is written.
      const script = run
        ? (scalar(run) ?? [run.value, ...run.lines].join('\n')).replace(/(^|\s)#.*$/gm, '$1').trim()
        : '';
      const uses = step.get('uses')?.value ?? '';
      const runsTests =
        RUNS_TESTS.some((pattern) => pattern.test(script)) || /^["']?cypress-io\/github-action@/.test(uses);
      if (!runsTests) continue;
      found.steps.push(script || uses);
      if (toleratesFailure(step)) found.tolerant += 1;
    }
  }
  return found;
}
