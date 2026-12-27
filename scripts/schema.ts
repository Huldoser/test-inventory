import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGenerator } from 'ts-json-schema-generator';

const root = path.resolve(import.meta.dirname, '..');

export const schemaPath = path.join(root, 'schema', 'v1.json');
export const diffSchemaPath = path.join(root, 'schema', 'diff-v1.json');
export const workspaceSchemaPath = path.join(root, 'schema', 'workspace-v1.json');
export const workspaceDiffSchemaPath = path.join(root, 'schema', 'workspace-diff-v1.json');
export const auditSchemaPath = path.join(root, 'schema', 'audit-v1.json');

/** Sets that later releases may add values to; a reader of v1 must accept a value it doesn't know yet. */
const OPEN_SETS = [
  'Framework',
  'TestState',
  'StateSource',
  'SettingSource',
  'DiagnosticCode',
  'ChangeKind',
  'MatchMethod',
  'GuardrailKind',
];

const SCHEMA_KINDS = {
  inventory: { type: 'Inventory', file: 'v1' },
  diff: { type: 'InventoryDiff', file: 'diff-v1' },
  workspace: { type: 'WorkspaceInventory', file: 'workspace-v1' },
  workspaceDiff: { type: 'WorkspaceDiff', file: 'workspace-diff-v1' },
  audit: { type: 'AuditReport', file: 'audit-v1' },
} as const;

export function generateSchema(kind: keyof typeof SCHEMA_KINDS = 'inventory'): string {
  const { type, file } = SCHEMA_KINDS[kind];
  const schema = createGenerator({
    path: path.join(root, 'src', 'types.ts'),
    tsconfig: path.join(root, 'tsconfig.json'),
    type,
    schemaId: `https://huldoser.github.io/test-inventory/schema/${file}.json`,
    sortProps: false,
    // Readers must ignore keys they don't know, so output that gained a key still validates against v1.
    additionalProperties: true,
  }).createSchema(type);
  const definitions = schema.definitions as Partial<
    Record<string, { type?: string; enum?: string[]; description?: string }>
  >;
  for (const name of OPEN_SETS) {
    const definition = definitions[name];
    if (!definition) continue;
    const { description, ...known } = definition;
    definitions[name] = {
      ...(description && { description: `${description} Other values may be added in later releases.` }),
      anyOf: [known, { type: 'string' }],
    } as never;
  }
  return `${JSON.stringify(schema, null, 2)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(schemaPath, generateSchema());
  writeFileSync(diffSchemaPath, generateSchema('diff'));
  writeFileSync(workspaceSchemaPath, generateSchema('workspace'));
  writeFileSync(workspaceDiffSchemaPath, generateSchema('workspaceDiff'));
  writeFileSync(auditSchemaPath, generateSchema('audit'));
}
