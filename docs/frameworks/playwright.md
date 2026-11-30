---
description: Scan Playwright tests without running them, interpret the inventory, and check Playwright syntax and limitations.
prev: false
next:
  text: Query recipes
  link: /guide/recipes
---

# Playwright

This guide covers **Playwright 1.31 or newer**. You need Node.js 22.12 or newer to run test-inventory and an
existing JavaScript or TypeScript test suite. The scanner reads your source without executing your tests or starting
a browser. These are minimum supported versions; [CI comparisons](/guide/runners#checked-in-ci) list tested versions.

[Choose another framework](/frameworks/) · [Use an AI client](/guide/agents)

## Install

<!--@include: ../guide/getting-started.md#install-->

## Scan your suite

Run from the folder containing your project's `package.json`:

```sh
npx test-inventory --framework playwright --pretty --output inventory.json
```

To select files explicitly, use quoted globs. This example matches the `trading-web` fixture used below;
adjust the globs to your suite's layout:

<!-- scan: trading-web -->

```sh
npx test-inventory "tests/**/*.spec.ts" --framework playwright --output inventory.json
```

The command replaces `inventory.json` once the new output is complete. It does not change your test files.

## Check the result

<!--@include: ../guide/getting-started.md#check-result-->

## Find skipped tests

```sh
npx test-inventory --framework playwright --state skip --state fixme --fields fullName,state,condition,reason --pretty
```

This uses the same file selection as the first scan. If you supplied globs, `--root` or `--framework-version`,
repeat those options here.

This selects source declarations marked skip or fixme; it is not a report of a test run.
See [query recipes](/guide/recipes) for other inventory queries.

## Example

<!--@include: ../guide/examples.md#example-playwright-->

## Playwright projects and declaration counts

<!--@include: ../guide/examples.md#example-playwright-projects-->

## Configuration and limits

The scan finds `playwright.config.*` in the test file's folder and its ancestors. A config elsewhere that
reaches the file, such as `apps/web/playwright.config.ts` with `testDir: '../../e2e'`, is not found from it.
It reads file and project selection, run settings, modes and `forbidOnly`. Each project reports the recording settings inherited or overridden in its `use` options.
Each test reports fixed waits from its body, enclosing hooks and called helpers. See the [output reference](/reference/output#tests).

The package's original `test` function also carries module exports. A call such as `playwright.defineConfig(...)`
or `playwright.chromium.launch()` through a default or CommonJS import is configuration or a library call, not an
invalid test declaration; so are `firefox`, `webkit`, `request`, `devices`, `selectors`, `errors`, `mergeTests` and
`mergeExpects`. Extended test functions do not inherit those module exports.

A package script running `playwright test tests/orders.spec.ts` applies the argument as a regular expression to
the full path of each eligible test file. With no config, discovery uses Playwright's default filenames and ignore
rules in the script's folder. Multiple scripts can select different files, and plain `playwright test` collects
the full set. A filtered project with tests collects its prerequisite projects and teardown, including transitive prerequisites.
Empty specs, hook-only specs and imports that only provide data do not activate setup. The project's `grep` and
`grepInvert` also apply before setup is selected. Discovery retains setup when a selected spec may load tests from
another module or its contents cannot be read. See [package script file filters](/reference/output#configs) for the supported arguments.

A spec can load test declarations through a local import, `require()`, or a re-export. The entry in the inventory points
to the spec that loads the tests. Its `declaredAt` field gives the declaration in the imported file. When every test in
the spec comes from one file with a different extension, Playwright checks the file argument against that source.
A matching enclosing `test.describe` can still select tests it contains.

::: details Shared-module collection order and TypeScript imports

- During discovery, a shared module's top-level tests belong to the first spec that imports it in each Playwright
  command. Playwright collects files in project order and sorts entries within each directory, so separate package
  scripts can register the same test in different specs.
- Calling an exported test helper registers its tests at each call. An immediately invoked function can load a module
  during collection.
- Imports in a branch ruled out by a literal condition, an empty loop, or code after a `break` or `return` leave that
  module available to later specs. A loop's initializer still runs, and a `continue` reaches its update. Direct test
  declarations under conditions retain their guards.
- In TypeScript specs, a type-only or unused import does not load the imported module's tests. A bare import, a
  re-export of a value, or an import used by an expression or JSX component can register tests when the module loads.

:::

A config chosen with the runner's `--config` counts when a package.json script in the file's folder or above names it,
including discovery without globs when the file has no config above it, or one the scan can't read. A GitHub Actions step can also name the config directly or through a literal input to a local reusable workflow, as in [workflow config discovery](/reference/output#configs). A config built by a function the project writes, such as `configureE2e({ port: 3002 })`
imported from a local file or a workspace package, is read from what the function returns, with its parameters set
from the call's arguments. One from an installed package, an async one, or one with more than one `return` cannot be
worked out.

When `projects` is built at runtime, for example with `config.projects.push()` in a loop, a scan without globs keeps
candidate files selected by readable top-level `testDir`, `testMatch`, `testIgnore` and `respectGitIgnore` settings.
These are candidates, not confirmed project members: `projects` stays `null`, and a `config-value-unknown` error says
the inventory may be incomplete. Project overrides can select other files or exclude candidates. If those top-level
file settings are also unknown, no candidates are inferred; use explicit globs. A known empty `projects: []` still
selects no files.

For a project's `grep`, the test's text contains its project, file, config `tag`, describe and test titles and tags.
Option tags are placed at the end; Playwright places a describe's tags after its title. Only a pattern depending
on that order can distinguish them. A test excluded by `grep` remains in the inventory, with that project missing
from its `projects`.

Calls to `testInfo.setTimeout()` and `testInfo.slow()` are not read. Nor are calls in an imported function passed
to a hook by name, such as `test.beforeEach(slowOnCI)`.

A loop that registers the same title path twice gives a `duplicate-title` error and `notLoaded` tests, as
Playwright refuses the file. A loop whose iteration count is unknown gives a `test-in-loop` warning; a fixed title
alone does not prove that the loop runs more than once.

Destructuring a member from an imported test object does not make an unresolved wrapper supported. If the scan
cannot follow the object, it reports `unresolved-test-import` instead of treating its `describe` member as a test.
An `await` inside a nested helper function does not produce an `async-describe` error; that check concerns the
describe callback's own execution.

### States set in helper functions

In Playwright, a `test.skip()`, `test.fixme()`, `test.fail()` or `test.describe.configure()` call inside a plain
function applies to the tests, hooks and describes that call that function by name, also through helpers that call
other helpers. A function called from the file or a describe may also be imported from another file:

```ts
function skipWithoutMarketData() {
  test.skip(!process.env.MARKET_DATA_URL, 'needs the market data feed');
}

test('streams AAPL quotes', async ({ page }) => {
  skipWithoutMarketData(); // state: skip, isConditional: true
});
```

When the file exports the function, or nothing in the file calls it by name, the scan can't tell which tests it
affects, and a `state-in-helper` warning says the call was not applied. A function the file declares and passes by
name to a hook or a test, as in `test.beforeEach(skipWithoutMarketData)`, is read as if its code were written there.

### Fixtures, snapshots and dependency hashes

The hash does not follow `webServer` commands or `teardown` projects. Nondefault snapshot paths from
`snapshotPathTemplate`, `snapshotDir` or a matcher's `pathTemplate` give snapshot tests a
`dependency-not-followed` warning at that setting.

A test's fixtures are those requested by the test, surrounding hooks, conditions such as
`test.skip(({ account }) => ...)` and `test.use()` values in reachable code, including helpers taking the test
object, plus the fixtures those request. Taking the fixtures object whole, an unreadable fixture function (such as
a hook returned by a factory or held in a `let`), or a fixture from an installed package includes every fixture
of the test object. An automatic fixture, or an override of built-in fixtures or options such as `page`, `context`,
`storageState` or `baseURL`, enters every test's hash. `base.extend(fixtures)` without an object literal takes
all fixtures.

A screenshot without a name, or with a runtime name, takes all files in the spec's `-snapshots` folder. A known
name takes every matching prefix, so `holdings.png` also takes `holdings-by-sector-chromium-linux.png`.
These broader dependencies can change a hash even when the changed code does not affect that test.

::: details Exact file selection

<!--@include: ../reference/output.md#files-playwright-->

:::

## Supported syntax

<!--@include: ../reference/syntax.md#syntax-playwright-->

The [shared syntax rules](/reference/syntax#in-every-runner) also apply.

## Next

- [Shared limits](/guide/limits): imports, generated tests, conditions and dependency coverage.
- [Key concepts](/guide/concepts): counts, states, IDs and hashes.
- [Output reference](/reference/output) and [diagnostics](/reference/diagnostics): interpret every field and warning.
- [CLI](/guide/cli), [library](/guide/library) and [MCP](/guide/agents): use the same inventory through each interface.
- [Compare runners](/guide/runners): differences from runner collection and execution reports.
