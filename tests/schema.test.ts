import { readFileSync } from 'node:fs';
import { Ajv, type SchemaObject } from 'ajv';
import { describe, expect, it } from 'vitest';
import {
  auditSchemaPath,
  diffSchemaPath,
  generateSchema,
  schemaPath,
  workspaceDiffSchemaPath,
  workspaceSchemaPath,
} from '../scripts/schema.ts';
import { auditWorkspace, diffInventories, diffWorkspace, scanWorkspace } from '../src/index.ts';
import { PLAYWRIGHT_IMPORT, scanPlaywright, schema, strictSchema } from './helpers.ts';
import { PLAYWRIGHT_PACKAGE, project } from './project.ts';

const validate = new Ajv({ allErrors: true }).compile(schema);
const validateStrict = new Ajv({ allErrors: true }).compile(strictSchema);

const output = scanPlaywright(`${PLAYWRIGHT_IMPORT}
import { TAGS } from './tags';
test.describe('orders', { tag: '@orders' }, () => {
  test('cancels an open limit order', { tag: TAGS.risk }, async () => {});
  test.fixme('rejects an order above buying power', async ({ browserName }) => {});
});
`);

describe('schema/diff-v1.json', () => {
  it('is generated from the exported diff types and validates a comparison', () => {
    const written = readFileSync(diffSchemaPath, 'utf8');
    expect(written).toBe(generateSchema('diff'));
    const validateDiff = new Ajv({ allErrors: true }).compile(JSON.parse(written));
    expect(validateDiff(diffInventories(output, output))).toBe(true);
    expect(validateDiff({ schemaVersion: 1, changes: [] })).toBe(false);
  }, 20_000);
});

describe('schema/workspace-v1.json', () => {
  it('is generated from WorkspaceInventory and validates a workspace scan', async () => {
    const written = readFileSync(workspaceSchemaPath, 'utf8');
    expect(written).toBe(generateSchema('workspace'));
    const validateWorkspace = new Ajv({ allErrors: true }).compile(JSON.parse(written));
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'playwright.config.ts': 'export default {};\n',
      'orders.spec.ts': `${PLAYWRIGHT_IMPORT}\ntest('cancels an open limit order', async () => {});\n`,
    });
    const workspace = await scanWorkspace({ root });
    expect(validateWorkspace(workspace)).toBe(true);
    expect(validateWorkspace({ schemaVersion: 1, inventories: [] })).toBe(false);

    const writtenDiff = readFileSync(workspaceDiffSchemaPath, 'utf8');
    expect(writtenDiff).toBe(generateSchema('workspaceDiff'));
    const validateWorkspaceDiff = new Ajv({ allErrors: true }).compile(JSON.parse(writtenDiff));
    expect(validateWorkspaceDiff(diffWorkspace(workspace, workspace))).toBe(true);
    expect(validateWorkspaceDiff({ schemaVersion: 1, diffs: [] })).toBe(false);
  }, 20_000);
});

describe('schema/audit-v1.json', () => {
  it('is generated from AuditReport, is exported, and validates an audit with every kind of finding', async () => {
    const written = readFileSync(auditSchemaPath, 'utf8');
    expect(written).toBe(generateSchema('audit'));
    const manifest = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    expect(JSON.parse(manifest)).toHaveProperty(['exports', './schema/audit-v1.json'], './schema/audit-v1.json');
    const validateAudit = new Ajv({ allErrors: true }).compile(JSON.parse(written));
    const root = project({
      'package.json': PLAYWRIGHT_PACKAGE,
      'playwright.config.ts': "export default { testDir: 'e2e' };\n",
      'e2e/broken.spec.ts': 'const = ;\n',
      'e2e/orders.spec.ts': `import { expect, test } from '@playwright/test';
test.only('cancels an open limit order', async ({ page }) => {
  await page.waitForTimeout(500);
  expect(true).toBe(true);
  expect(page).toHaveTitle('Orders');
  try { expect(1).toBe(2); } catch {}
});
test('fills an order', () => {});
test('routes an order', () => { const venue = 'NYSE'; });

test.skip('rejects an order', () => {});
`,
      'legacy/fees.spec.ts': `${PLAYWRIGHT_IMPORT}\ntest('charges a fee', async () => {});\n`,
    });
    const report = await auditWorkspace({ root });
    expect(validateAudit(report)).toBe(true);
    const { unknownFiles, fixedWaits, ...lists } = report.findings;
    expect(unknownFiles).toEqual([]);
    expect(fixedWaits.tests).toHaveLength(1);
    for (const [name, items] of Object.entries(lists)) expect(items, name).not.toEqual([]);
    expect(validateAudit({ schemaVersion: 1, findings: {} })).toBe(false);
  }, 20_000);
});

/** A copy of the scan output with one value changed, in shapes the types don't allow. */
function edited(path: (string | number)[], value: unknown): unknown {
  const copy = structuredClone(output) as unknown as Record<string | number, unknown>;
  const key = path[path.length - 1];
  let target = copy;
  for (const step of path.slice(0, -1)) target = target[step] as Record<string | number, unknown>;
  target[key] = value;
  return copy;
}

describe('schema/v1.json', () => {
  // Generating the schema runs the TypeScript compiler: over 4 s on the macOS Intel runner, which once took 9.9 s.
  it('is generated from the current src/types.ts (run npm run schema)', () => {
    expect(readFileSync(schemaPath, 'utf8')).toBe(generateSchema());
  }, 20_000);

  it('accepts scan output, with no keys outside the schema', () => {
    validateStrict(output);
    expect(validateStrict.errors).toBeNull();
  });

  it('requires every key of every object', () => {
    for (const definition of Object.values(schema.definitions as Record<string, SchemaObject>)) {
      if (definition.properties) expect(definition.required).toEqual(Object.keys(definition.properties as object));
    }
  });

  it('accepts a key it does not know, so readers of v1 keep working when keys are added', () => {
    const withNewKey = edited(['tests', 0, 'owners'], ['@trading-desk']);
    expect(validate(withNewKey)).toBe(true);
    expect(validateStrict(withNewKey)).toBe(false);
  });

  it.each([
    ['state', ['tests', 1, 'state'], 'flaky'],
    ['diagnostic code', ['diagnostics', 0, 'code'], 'unresolved-constant'],
    ['state source', ['tests', 1, 'stateSource'], 'project'],
    ['framework', ['framework'], 'ava'],
  ])('accepts a %s it does not know, as the set is open, and the strict copy rejects it', (_, path, value) => {
    expect(validate(edited(path, value))).toBe(true);
    expect(validateStrict(edited(path, value))).toBe(false);
  });

  it.each([
    ['a number as the state', ['tests', 1, 'state'], 3],
    ['a test without bodyHash', ['tests', 0, 'bodyHash'], undefined],
    ['an id in upper case', ['tests', 0, 'id'], 'FCA65859363F6383'],
    ['a suite id one character short', ['tests', 0, 'suiteId'], 'aa04cf305abe56d'],
    ['a 0-based column', ['tests', 0, 'columnStart'], 0],
    ['a fractional count', ['summary', 'testCount'], 2.5],
    ['null instead of an empty tag list', ['suites', 0, 'tags'], null],
    ['schemaVersion 2', ['schemaVersion'], 2],
  ])('rejects %s', (_, path, value) => {
    expect(validate(edited(path, value))).toBe(false);
  });
});
