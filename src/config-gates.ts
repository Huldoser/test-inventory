import path from 'node:path';
import type { Expression, ExpressionStatement, Node, ObjectExpression } from 'oxc-parser';
import { childNodes, propertyKey, unwrap } from './ast.ts';
import { readToml } from './toml.ts';
import { parseFile } from './parse.ts';

/** The lowest coverage a config accepts, for all files or for those of one glob. */
export interface CoverageGate {
  /** The glob or path the threshold is for; `global` for every file. */
  scope: string;
  metric: string;
  value: number;
  lineStart: number;
}

/** What a runner's config refuses a run for. */
export interface ConfigGates {
  /** The highest threshold of each scope and metric. */
  coverage: Map<string, CoverageGate>;
  /** Whether a threshold is computed, so that one that is missing here may still be there. */
  isCoverageUnknown: boolean;
  forbidsOnly: boolean;
}

const METRICS = ['lines', 'functions', 'branches', 'statements'];

/** The value of a constant given by name, however many names it goes through. */
function valueOf(value: Node, constants: ReadonlyMap<string, Expression>): Expression {
  let node = unwrap(value as Expression);
  for (const seen = new Set<string>(); node.type === 'Identifier' && !seen.has(node.name);) {
    seen.add(node.name);
    const constant = constants.get(node.name);
    if (constant) node = unwrap(constant);
  }
  return node;
}

function numberOf(node: Expression): number | null {
  if (node.type === 'Literal') return typeof node.value === 'number' ? node.value : null;
  if (node.type !== 'UnaryExpression' || node.operator !== '-') return null;
  const value = numberOf(unwrap(node.argument));
  return value === null ? null : -value;
}

/** Whether a value is written as one that sets nothing: `false`, `0`, `''`, `null` or `undefined`. */
function isOff(node: Expression): boolean {
  return (node.type === 'Literal' && !node.value) || (node.type === 'Identifier' && node.name === 'undefined');
}

// Bun enforces ratios for lines and functions when coverage is enabled with a text reporter.
// Compare only explicit settings. A missing key may inherit a default or a command-line override.
function bunGates(text: string): ConfigGates | null {
  try {
    const { test } = readToml(text);
    if (!test || typeof test !== 'object' || Array.isArray(test) || test.coverage !== true) return null;
    const reporter = test.coverageReporter;
    if (reporter !== undefined && reporter !== 'text' && !(Array.isArray(reporter) && reporter.includes('text')))
      return null;
    const threshold = test.coverageThreshold;
    const coverage = new Map<string, CoverageGate>();
    const lineStart = text.split('\n').findIndex((line) => /^\s*(?:test\.)?coverageThreshold\s*=/.test(line)) + 1;
    if (!lineStart) return null;
    const add = (metric: string, value: unknown) => {
      if (typeof value === 'number' && value >= 0 && value <= 1)
        coverage.set(metric, { metric, scope: 'global', value: Number((value * 100).toPrecision(15)), lineStart });
    };
    if (threshold && typeof threshold === 'object' && !Array.isArray(threshold)) {
      add('lines', threshold.lines);
      add('functions', threshold.functions);
    } else add('overall', threshold);
    return { coverage, isCoverageUnknown: true, forbidsOnly: false };
  } catch {
    return null;
  }
}

/**
 * The coverage thresholds and `forbidOnly` of a runner's config, read from its code, so that a comment sets nothing;
 * null when it can't be parsed. Of a package.json, only the parts that are such a config are read.
 */
export function readConfigGates(file: string, text: string): ConfigGates | null {
  if (path.basename(file) === 'bunfig.toml') return bunGates(text);
  const isJson = file.endsWith('.json');
  // In brackets, JSON is an expression, comments and trailing commas included.
  const { program, source, error } = parseFile(isJson ? 'config.js' : file, isJson ? `(${text}\n)` : text);
  if (error) return null;
  const gates: ConfigGates = { coverage: new Map(), isCoverageUnknown: false, forbidsOnly: false };
  const constants = new Map<string, Expression>();
  const forbidOnly: boolean[] = [];

  const setGate = (scope: string, metric: string, value: number, at: Node) => {
    const key = `${scope}\0${metric}`;
    const known = gates.coverage.get(key);
    if (known && known.value >= value) return;
    gates.coverage.set(key, { scope, metric, value, lineStart: source.line(at.start) });
  };
  /** Each property of an object with its value, those of the constants spread into it included. */
  const properties = function* (
    object: ObjectExpression,
    around: readonly Node[] = [],
  ): Generator<[string, Expression, Node]> {
    for (const property of object.properties) {
      if (property.type === 'SpreadElement') {
        const spread = valueOf(property.argument, constants);
        // An object spread into itself has no end.
        if (spread.type === 'ObjectExpression' && !around.includes(spread))
          yield* properties(spread, [...around, object]);
        else gates.isCoverageUnknown = true;
        continue;
      }
      const { key: name } = property;
      const key =
        name.type === 'Literal' && typeof name.value === 'number' ? String(name.value) : propertyKey(property);
      if (key === null) gates.isCoverageUnknown = true;
      else yield [key, valueOf(property.value, constants), property];
    }
  };
  const readMetric = (scope: string, metric: string, value: Expression, at: Node) => {
    const minimum = numberOf(value);
    if (minimum !== null) setGate(scope, metric, minimum, at);
    else if (!isOff(value)) gates.isCoverageUnknown = true;
  };
  /** Thresholds for every file and, at the top, for the files of each glob. */
  const readThresholds = (value: Expression, scope: string | null = null) => {
    if (value.type !== 'ObjectExpression') {
      if (!isOff(value)) gates.isCoverageUnknown = true;
      return;
    }
    for (const [key, item, at] of properties(value)) {
      if (METRICS.includes(key)) readMetric(scope ?? 'global', key, item, at);
      else if (key === '100') {
        // Vitest's short way to ask for all of each.
        if (!isOff(item)) for (const metric of METRICS) setGate(scope ?? 'global', metric, 100, at);
      } else if (scope === null && item.type === 'ObjectExpression') readThresholds(item, key);
    }
  };
  /** The options of c8, nyc, or Vitest's `coverage`, which had its thresholds beside the others before Vitest 1. */
  const readCoverage = (value: Expression) => {
    if (value.type !== 'ObjectExpression') return;
    for (const [key, item, at] of properties(value)) {
      if (METRICS.includes(key)) readMetric('global', key, item, at);
      else if (key === 'thresholds') readThresholds(item);
    }
  };

  const collect = (node: Node): void => {
    if (node.type === 'VariableDeclaration' && node.kind === 'const') {
      for (const { id, init } of node.declarations) if (id.type === 'Identifier' && init) constants.set(id.name, init);
    }
    for (const child of childNodes(node)) collect(child);
  };
  const visit = (node: Node): void => {
    if (node.type === 'Property') {
      const key = propertyKey(node);
      const value = valueOf(node.value, constants);
      if (key === 'coverage') readCoverage(value);
      else if (key === 'coverageThreshold') readThresholds(value);
      else if (key === 'forbidOnly') forbidOnly.push(!isOff(value));
    }
    for (const child of childNodes(node)) visit(child);
  };
  collect(program);
  if (path.basename(file) === 'package.json') {
    const manifest = unwrap((program.body[0] as ExpressionStatement).expression);
    if (manifest.type !== 'ObjectExpression') return null;
    for (const [key, value] of properties(manifest)) {
      if (key === 'jest') visit(value);
      else if (key === 'c8' || key === 'nyc') readCoverage(value);
    }
  } else visit(program);
  gates.forbidsOnly = forbidOnly.length > 0 && forbidOnly.every(Boolean);
  return gates;
}
