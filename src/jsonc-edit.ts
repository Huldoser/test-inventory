import type { Expression, ExpressionStatement, ObjectProperty } from 'oxc-parser';
import { propertyKey, unwrap } from './ast.ts';
import { parseFile } from './parse.ts';

type JsonObject = Record<string, unknown>;

interface Edit {
  start: number;
  end: number;
  text: string;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The text of a JSON file with comments, changed from one value to another. Only what differs is written anew, so that
 * the comments and the layout of the rest stay. No key of `before` may be missing from `after`.
 */
export function editJsonc(text: string, before: JsonObject, after: JsonObject): string {
  const edits: Edit[] = [];
  const print = (value: unknown, depth: number) =>
    JSON.stringify(value, null, 2).replaceAll('\n', `\n${'  '.repeat(depth)}`);
  const append = (last: { end: number }, item: string, depth: number) => {
    edits.push({ start: last.end, end: last.end, text: `,\n${'  '.repeat(depth)}${item}` });
  };
  // The text was read as JSON, so it has no other keys than names, and no gaps in its lists.
  const change = (node: Expression, from: unknown, to: unknown, depth: number): void => {
    if (same(from, to)) return;
    if (node.type === 'ObjectExpression' && node.properties.length > 0 && isObject(to)) {
      const old = from as JsonObject;
      const properties = node.properties as ObjectProperty[];
      for (const property of properties) {
        const key = propertyKey(property) as string;
        change(property.value, old[key], to[key], depth + 1);
      }
      for (const key of Object.keys(to).filter((name) => !(name in old))) {
        append(properties[properties.length - 1], `${JSON.stringify(key)}: ${print(to[key], depth + 1)}`, depth + 1);
      }
      return;
    }
    if (node.type === 'ArrayExpression' && node.elements.length > 0 && Array.isArray(to)) {
      const { length } = from as unknown[];
      if (same(from, to.slice(0, length))) {
        for (const item of to.slice(length))
          append(node.elements[length - 1] as Expression, print(item, depth + 1), depth + 1);
        return;
      }
    }
    edits.push({ start: node.start, end: node.end, text: print(to, depth) });
  };
  // In brackets, an object is an expression, and every position is one further.
  const { program } = parseFile('settings.js', `(${text}\n)`);
  change(unwrap((program.body[0] as ExpressionStatement).expression), before, after, 0);
  return edits
    .reverse()
    .reduce((edited, { start, end, text: put }) => edited.slice(0, start - 1) + put + edited.slice(end - 1), text);
}
