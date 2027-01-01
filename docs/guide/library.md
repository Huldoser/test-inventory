---
description: Scan, filter and compare inventories using the library, with TypeScript types and JSON Schemas.
---

# Library

The package also exports the functions the command line uses. It is ESM only.

For a complete runnable file, use the [library workflow](/guide/workflows#complete-library-script).
Feature-specific minimum versions are listed in [compatibility](/guide/compatibility).

```ts
import { discoverRunners, filterInventory, pickTestFields, scan, scanSource, scanWorkspace } from 'test-inventory';
```

## scan

Scans the files that match the patterns and returns the inventory. The options are the same as on the
[command line](/guide/cli), in camel case, and `signal`, an `AbortSignal` that stops the scan between files, as a
server does when its client goes away.

<!-- types: scan, ScanOptions, Framework, CommentsMode -->

To count the tests that are always skipped in the web app:

```ts
const inventory = await scan({
  patterns: ['tests/**/*.spec.ts'],
  framework: 'playwright',
  root: 'apps/trading-web',
  ignore: ['tests/legacy/**'],
});

const skipped = inventory.tests.filter((test) => test.isSkipped && !test.isConditional);
console.log(`${skipped.length} tests are always skipped`);
```

## explainFile

`await explainFile('tests/orders.test.ts', { root })` reports static selection for each discovered runner.
Use `frameworks` to limit the answer and `formatExplanation()` for the CLI text. The [CLI guide](/guide/cli#explain-one-file)
explains why a file can contain declarations even when its selection is unknown.

<!-- types: explainFile, ExplainOptions, FileExplanation, RunnerSelection, formatExplanation -->

## discoverRunners

Finds runners from manifests, configs and direct Node or Bun test imports in canonical order.
Pass `declaredOnly: true` to inspect only manifests and configs.
Returns an empty array when no supported runner is found.

<!-- types: discoverRunners, DiscoverRunnersOptions -->

```ts
const runners = discoverRunners({ root: 'apps/trading-platform' });
// ['playwright', 'vitest']
```

## scanWorkspace

Scans every discovered runner under `root` (or the explicit `frameworks` list) and returns a `WorkspaceInventory` with
combined counts and per-runner inventories. When multiple runners read the same file, cross-runner duplicates and
`framework-mismatch` noise are dropped from non-owning runners. `filterInventory()`, `pickTestFields()`, `runCommands()`
and `formatSarif()` all accept a `WorkspaceInventory` directly.

<!-- types: scanWorkspace, WorkspaceScanOptions, WorkspaceInventory -->

```ts
import { filterInventory, runCommands, scanWorkspace } from 'test-inventory';

const workspace = await scanWorkspace({ root: '.' });
const affected = filterInventory(workspace, { related: ['packages/shared/pricing.ts'] });
for (const { command } of runCommands(affected)) console.log(command);
```

## scanSource

Scans the code of one file without reading anything from disk. Use it in editors, linters or tests.

<!-- types: scanSource, ScanSourceOptions -->

To read the state of a test from code that is not on disk:

```ts
const inventory = scanSource({
  code: "import { test } from 'vitest';\ntest.todo('charges the daily borrow fee');",
  relativeFilePath: 'tests/orders/short-selling.test.ts',
  framework: 'vitest',
  frameworkVersion: '5.0.3',
});
inventory.tests[0].state; // 'todo'
```

Because it reads no files, `scanSource` cannot follow a custom `test` object imported from a fixtures file. Tests
that use one are reported with an `unresolved-test-import` diagnostic; `scan` follows the import.

## filterInventory

Keeps the tests that pass a filter, as the [filter options](/guide/cli#filters) on the command line do. The result is
an inventory of those tests, which still matches the JSON Schema.

<!-- types: filterInventory, InventoryFilter -->

To list the smoke tests that are marked fixme, with their files:

```ts
const inventory = await scan({ patterns: ['tests/**/*.spec.ts'], framework: 'playwright' });
const fixme = filterInventory(inventory, { states: ['fixme'], tags: ['@smoke'] });

for (const test of fixme.tests) console.log(`${test.relativeFilePath}:${test.lineStart} ${test.fullName}`);
```

## pickTestFields

Keeps only `id` and the given keys on each test, as `--fields` does, to make the output smaller. TypeScript knows
which keys are left.

<!-- types: pickTestFields, PickedInventory, PickedWorkspaceInventory -->

```ts
const short = pickTestFields(fixme, ['fullName', 'reason']);
short.tests[0].reason; // string | null
```

## runCommands

The command lines that run the tests an inventory keeps, as `--format commands` prints them: one for each config, and
for Cypress one for each testing type, with the projects that run the tests. See
[Commands that run the tests](/guide/cli#commands-that-run-the-tests) for how each runner takes the files.

<!-- types: runCommands, RunCommand, RunCommandsOptions, PackageManager -->

To run the tests a change to the orders blotter can affect:

```ts
const affected = filterInventory(inventory, { related: ['pages/orders-blotter.ts'] });
for (const { command, caveat } of runCommands(affected)) console.log(caveat ?? '', command);
```

The commands start with `npx`. `packageManager: 'auto'` takes the package manager from the nearest lockfile, in `root` or
a folder above it, as the command line does:

```ts
runCommands(affected, { packageManager: 'auto', root: 'packages/web' });
```

## diffInventories

Compares two complete saved inventories, matching tests by id and body hash. See [Compare inventories](/guide/diff)
for matching rules, change categories, hash compatibility and incomplete-scan warnings.

<!-- types: diffInventories, InventoryDiff, TestChange, ChangeKind, MatchMethod, CloneGroup, GuardrailChange, GuardrailKind -->

Read complete scans saved with the same version and scan options, then compare them:

```ts
import { readFileSync } from 'node:fs';
import { diffInventories, formatDiffMarkdown, type Inventory } from 'test-inventory';

const before: Inventory = JSON.parse(readFileSync('inventories/base.json', 'utf8'));
const after: Inventory = JSON.parse(readFileSync('inventories/head.json', 'utf8'));
const diff = diffInventories(before, after);

console.log(diff.summary.newlySkipped);
console.log(diff.warnings);
console.log(formatDiffMarkdown(diff));
```

The comparison validates the inventories at runtime. A TypeScript annotation on parsed JSON is not validation.

## diffWorkspace

Compares two saved multi-runner workspace inventories (`--all` / `scanWorkspace()`), diffing each runner independently
and combining their summaries and warnings. Runners present in only one revision are compared against an empty
inventory so their tests appear as additions or removals.

<!-- types: diffWorkspace, WorkspaceDiff -->

## formatDiffMarkdown

Formats a single-runner or workspace diff as a Markdown summary and table. Titles and paths are escaped as text.

<!-- types: formatDiffMarkdown -->

## diffGit and diffWorkspaceGit

Scans a git revision (`baseRef`) and compares it against the current working tree, the staged files (`staged`) or another
git revision (`headRef`) without modifying the repository. Returns the resolved commit SHAs and the `deletedFiles`
alongside the `InventoryDiff` (`diffGit`) or `WorkspaceDiff` (`diffWorkspaceGit`).

<!-- types: diffGit, GitDiffOptions, GitDiffResult, diffWorkspaceGit, WorkspaceGitDiffOptions, WorkspaceGitDiffResult -->

```ts
import { diffGit, diffWorkspaceGit, formatDiffMarkdown } from 'test-inventory';

const { baseCommit, diff } = await diffGit({ baseRef: 'origin/main', framework: 'playwright' });
console.log(baseCommit, formatDiffMarkdown(diff));

const workspace = await diffWorkspaceGit({ baseRef: 'origin/main' });
console.log(formatDiffMarkdown(workspace.diff));
```

## diffFindings

Lists the changes in a diff that can hide a failure, each with its
[category](/guide/diff#findings-that-can-hide-a-failure), place and a message. `evaluateDiffFailOn()` returns only the
categories. One excluded file gets one explanation even when several categories apply. Pass the `deletedFiles` that `diffGit()` and `diffWorkspaceGit()` return, so that removing the tests of
deleted code isn't a finding.

<!-- types: diffFindings, DiffFinding, DiffFindingCategory, DiffFindingsOptions -->

```ts
import { diffFindings, diffWorkspaceGit } from 'test-inventory';

const { diff, deletedFiles } = await diffWorkspaceGit({ baseRef: 'origin/main' });
for (const { category, relativeFilePath, message } of diffFindings(diff, { deletedFiles })) {
  console.log(category, relativeFilePath, message);
}
```

## formatSarif and formatDiffSarif

Formats static scan findings (`formatSarif`) or diff regressions (`formatDiffSarif`) as a SARIF 2.1.0 JSON object ready
for GitHub Code Scanning or IDE SARIF viewers. `formatSarif()` takes a scan of one runner or a workspace, or the report of
`auditWorkspace()`, which also has the test files no runner collects. `formatDiffSarif()` takes the `deletedFiles` that
`diffGit()` returns, as `diffFindings()` does.

<!-- types: formatSarif, formatDiffSarif, SarifLog, SarifRule, SarifResult, SarifLocation, SarifLevel -->

## auditWorkspace and initHooks

`auditWorkspace()` scans all detected runners and candidate test files on disk to build an `AuditReport`,
`formatAuditText()` formats the human-readable scorecard, `evaluateAuditFailOn()` / `evaluateDiffFailOn()` evaluate
`--fail-on` gates, `parseDiffFailOn()` reads and checks the categories of a diff gate, and `initHooks()` installs [local hooks](/guide/cli#audit-and-local-hooks) for Claude Code, Cursor,
Gemini CLI and git's `pre-commit`.

<!-- types: auditWorkspace, buildAuditReport, formatAuditText, evaluateAuditFailOn, evaluateDiffFailOn, parseDiffFailOn, AuditReport, initHooks, InitHooksOptions, InitHooksResult -->

## Inventory

Both scan functions return an inventory, the object the command line writes as JSON. The
[output reference](/reference/output) describes each of its records key by key.

<!-- types: Inventory, Tool -->

## Errors

Every function throws a `TypeError` that names the option when an option is invalid. Anything about the scanned code
or files becomes a [diagnostic](/reference/diagnostics) in the result. A scan whose `signal` aborts rejects with the
signal's `reason`, as `fetch` does.

## JSON Schema

The output's JSON Schema ships with the package, under the `schemaVersion` it describes, so a reader can pin the
version of the format it understands:

```ts
import schema from 'test-inventory/schema/v1.json' with { type: 'json' };
import diffSchema from 'test-inventory/schema/diff-v1.json' with { type: 'json' };
import workspaceSchema from 'test-inventory/schema/workspace-v1.json' with { type: 'json' };
import workspaceDiffSchema from 'test-inventory/schema/workspace-diff-v1.json' with { type: 'json' };
import auditSchema from 'test-inventory/schema/audit-v1.json' with { type: 'json' };
```

It is also published at [huldoser.github.io/test-inventory/schema/v1.json](https://huldoser.github.io/test-inventory/schema/v1.json),
the URL in its `$id`. The diff, workspace and audit schemas are published at
[schema/diff-v1.json](https://huldoser.github.io/test-inventory/schema/diff-v1.json),
[schema/workspace-v1.json](https://huldoser.github.io/test-inventory/schema/workspace-v1.json),
[schema/workspace-diff-v1.json](https://huldoser.github.io/test-inventory/schema/workspace-diff-v1.json) and
[schema/audit-v1.json](https://huldoser.github.io/test-inventory/schema/audit-v1.json).
