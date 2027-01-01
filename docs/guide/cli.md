---
description: The test-inventory command, its options and exit codes, and how it finds the framework and its version.
---

# Command line

This page describes scan options, followed by file and version detection. For an unexpected result, use
[troubleshooting](/guide/troubleshooting).

To audit every detected runner and uncollected test file on disk in a human-readable scorecard, run `test-inventory audit`
(with optional `--fail-on <rules>` to exit with code `1` on findings). To check what an AI agent or a commit does to the
tests, [install hooks](#audit-and-local-hooks) with `test-inventory init-hooks`. To compare saved scans or git revisions, use
`test-inventory diff old.json new.json` (for either single-runner or `--all` workspace JSON scans) or
`test-inventory diff --git <baseRef> [headRef | --staged] [--all] [--fail-on <rules>]`. It takes `--format json` (default),
`--format markdown` or `--format sarif`, `--pretty` for JSON/SARIF, and `--output` (`-o`). See
[Compare inventories](/guide/diff).

```sh
test-inventory [glob...] [options]
```

The globs select the test files, relative to `--root`. Quote them so the shell passes them on unchanged. Without globs,
the test files are those the Playwright, Vitest, Jest, Mocha, Jasmine, Cypress or WebdriverIO configs in the root and
the folders below it run, or for node:test and Bun the files `node --test` and `bun test` run, each with the config it
uses; see [configs](/reference/output#configs). `node_modules` and `.git` folders are always left out. As in the
runners, globs match folders and files whose names start with a dot, as in `.storybook/`. On Windows a `\` in a glob
separates folders, so `tests\**\*.spec.ts` works; on Linux and macOS it escapes the next character, as in
`tests/\[legacy\]/*.spec.ts`. A `/` separates folders on every system.
This normalization also applies when a node:test pattern names a linked folder explicitly.

Without scan globs, package scripts can narrow discovery using `jest --runTestsByPath tests/orders.spec.js`,
`vitest run orders`, or `playwright test orders`. Scripts using the same config contribute their combined file set.
These commands follow literal shell directory changes within the scanned project. Playwright also applies simple file filters to its default files in a package without a config.

For Playwright and Vitest projects built at runtime, readable top-level file settings select candidates with
`projects: null`.
A `config-value-unknown` error marks the result as incomplete; explicit globs can select additional files.
See the configuration limits of [Playwright](/frameworks/playwright#configuration-and-limits) and
[Vitest](/frameworks/vitest#configuration-and-limits).

| Option                        | Meaning                                                                                                                                                                                                                                       |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--framework <name>`          | `playwright`, `vitest`, `jest`, `mocha`, `jasmine`, `cypress`, `webdriverio`, `node` or `bun`. One run reads one framework. Default: the one the project uses; see [framework](#framework).                                                   |
| `--all`                       | Discover every test runner under `--root`, scan each, and write a combined workspace inventory (or combined `--format commands`, `jsonl`, or `sarif` output). Cannot be combined with `--framework` or `--framework-version`.                 |
| `--pattern <glob>`            | Select matching test files explicitly instead of reading runner configs (equivalent to positional globs). Can be given more than once.                                                                                                        |
| `--root <dir>`                | The project root. Paths in the output are relative to it. Default: the current folder.                                                                                                                                                        |
| `--ignore <glob>`             | Leave out matching files. Can be given more than once.                                                                                                                                                                                        |
| `--framework-version <x.y.z>` | Apply the rules of this version instead of the one read from the project.                                                                                                                                                                     |
| `--comments <mode>`           | Which tests get the comment lines above them: `all`, `non-active` or `none`. Default: `non-active`.                                                                                                                                           |
| `--expand-cases`              | One record per case of a `.each` or `.for` table and per pass of a loop whose values the scan can work out, each with the title the runner gives it and its `caseIndex`. Without it, a table or loop is one record with `caseCount`.          |
| `--test-package <name>`       | Treat exports of this package as this framework's test and assertion functions, such as `@nuxt/test-utils/playwright` or `@fast-check/jest`. Can be given more than once.                                                                     |
| `--assertion-helper <name>`   | Treat calls to this helper (`assertOrderFilled`, `ordersPage.expectFilled` or `*.expectFilled`) as runtime assertions so `assertionCount` and `hasAssertionCall` include them. Can be given more than once.                                   |
| `--state <state>`             | Keep tests in this state, such as `skip` or `fixme`. Can be given more than once.                                                                                                                                                             |
| `--tag <tag>`                 | Keep tests with this tag, as the output writes it, such as `@smoke`. Can be given more than once.                                                                                                                                             |
| `--grep <regex>`              | Keep tests whose `fullName` matches the regular expression, ignoring case.                                                                                                                                                                    |
| `--only`                      | Keep tests that use `.only`, or are inside a describe that does.                                                                                                                                                                              |
| `--without-reason`            | Keep non-active tests without a reason, including expected failures and conditional states, but excluding `notLoaded`.                                                                                                                        |
| `--unconditional`             | Keep tests whose effective state has no condition. Use `--state skip --without-reason --unconditional` to find tests always skipped without a reason, including skips inherited from a suite.                                                 |
| `--related <file>`            | Keep tests a change to this file can affect; see [Tests a change can affect](#tests-a-change-can-affect). Can be given more than once; `-` reads files from standard input, one per line.                                                     |
| `--strict-related`            | With `--related`, keep only tests whose resolved `dependencies` or `dependencyGlobs` match `related`, omitting fallback matches with `hasUnfollowedDependencies: true`.                                                                       |
| `--package-manager <name>`    | Runner launcher for `--format commands`: `npm` (`npx`), `pnpm` (`pnpm exec`), `yarn` (`yarn`), `bun` (`bunx`) or `auto` (detected from lockfiles). Default: `npm`.                                                                            |
| `--fields <keys>`             | Write only these keys of each test, separated by commas. `id` is always kept.                                                                                                                                                                 |
| `--format <format>`           | `json`, `jsonl` for one record per line, `commands` for the command lines that run the tests kept, or `sarif` for SARIF 2.1.0 findings; see [Commands that run the tests](#commands-that-run-the-tests) and [SARIF](#sarif). Default: `json`. |
| `-o, --output <file>`         | Write the output to a file instead of standard output. The file is replaced only once it is complete.                                                                                                                                         |
| `--pretty`                    | Indent the JSON with two spaces. Without it the JSON is on one line.                                                                                                                                                                          |
| `-h, --help`                  | Show the help.                                                                                                                                                                                                                                |
| `-v, --version`               | Show the version.                                                                                                                                                                                                                             |

## Filters

The filters reduce the returned inventory to matching tests; the scan still reads the selected source files. See
[key concepts](/guide/concepts) when interpreting states and counts. A test is kept when it passes
every filter given; a filter given more than once keeps a test that has any of its values. To list the tests in the
web app that are skipped or marked fixme, with their reasons:

<!-- scan: trading-web -->

```sh
npx test-inventory "tests/**/*.spec.ts" --framework playwright --state skip --state fixme --fields fullName,reason
```

Each test then has only `id` and the keys asked for:

<!-- output: trading-web -->

```json
{
  "id": "da2f5749ba9ab068",
  "fullName": "orders > limit orders > rejects a limit price far from the last trade",
  "reason": "confirm dialog stays open on WebKit"
}
```

The rest of the output describes the tests that were kept: `files` has their files, `suites` the describes around
them, `diagnostics` their problems and the ones that are not about a single test, and `summary` counts them. Files
and diagnostics whose tests were all left out are dropped too, but a file without tests stays with its errors, since
tests may be missing from the answer. `summary.fileCount` is still the number of files scanned, and each file's
`suiteCount` and `testCount` still count the whole file.

Output written with `--fields` leaves keys out of the test records, so it no longer matches the
[JSON Schema](/reference/output#versioning), which requires every key. Without `--fields`, filtered output matches it.

To keep only some files, give a narrower glob instead: the files left out are not read at all.

## Tests a change can affect

`--related` keeps the tests a change to a file can affect: those whose
[`dependencies`](/reference/output#tests) include it, which covers the tests themselves, the code, fixtures, test data,
configs, setup files and snapshots they use, and the tests that reach code the scan can't follow, which a change may
affect unseen. Matching Vite module patterns also select the test, including for newly added or deleted files. To list the web app's tests that use the orders blotter page object:

<!-- scan: trading-web -->

```sh
npx test-inventory "tests/**/*.spec.ts" --framework playwright --related pages/orders-blotter.ts --fields fullName
```

`--related -` reads the files from standard input, one per line, so the files a pull request changes can be piped in
from git. Paths are taken from the current folder, as git writes them when run from the root of the repository, also
when `--root` is a folder in it:

```sh
git diff --name-only origin/main... | npx test-inventory --framework playwright --related -
```

The scan reads the files as they are, so a deleted file is in no test's `dependencies`; the tests that imported it reach
a file that can't be read, and are kept. Installed packages aren't followed: a lockfile change keeps no test.

## Commands that run the tests

`--format commands` prints, in place of the inventory, a command line for each config that runs the tests kept, with
the projects that run them, to run from the project root. With `--related`, these are the tests a change can affect:

<!-- scan: trading-web -->

```sh
npx test-inventory "tests/**/*.spec.ts" --framework playwright --related pages/orders-blotter.ts --format commands
```

```text
npx playwright test tests/orders/limit-orders.spec.ts tests/orders/market-orders.spec.ts tests/orders/order-lifecycle.spec.ts tests/portfolio.spec.ts --config playwright.config.ts --project chromium webkit
```

Each runner gets the files the way it takes them: Jest exact paths, with `--runTestsByPath` and `--selectProjects`;
Vitest a `--project` for each project; Playwright the files before `--project`; Cypress one command for each testing
type, with `--component` for component tests; WebdriverIO a `--spec` for each file; node:test, which reads its
arguments as globs, paths with `[`, `]`, `*`, `?`, `{` and `}` in brackets, as `test/routes/[[]venue[]]/quotes.test.js`;
Bun paths that start with `./`.
Vitest takes each file as part of a path and Playwright as a regular expression, so a file whose path contains another
file's path runs too. Mocha adds the files named on its command line to the config's `spec`, so its command runs every
spec the config lists; a `#` line above a command says so. A test whose projects the scan couldn't work out runs in
every project of its config. When the config of Jasmine or Cypress is in a folder below the root, a `#` line names the
folder to start the runner in. Paths that a shell would split are quoted for a POSIX shell. `runCommands()` gives the
same commands from the [library](/guide/library#runcommands).

## JSON Lines

`--format jsonl` writes the same inventory with one record on each line, which `grep`, `jq -c` and tools that read
newline-delimited JSON, such as DuckDB, take one line at a time. Each line has a `type` key; the
[output reference](/reference/output#json-lines) lists the line types.

## SARIF

`--format sarif` writes a [SARIF 2.1.0](https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html) JSON log
compatible with GitHub Code Scanning and IDE SARIF viewers. On a scan, it reports focused (`.only`) tests, vacuous
assertions, unawaited async assertions, assertions that can't fail their test, fixed waits and sleeps, empty active tests, active tests without recognized
assertions, scanned files the runner doesn't collect (`file-not-run`), and scan errors. `test-inventory audit` reports the
same findings and, as `uncollected-test-file`, the test files on disk that no runner collects. On `test-inventory diff`, `--format sarif` reports
newly focused tests, newly skipped tests, removed tests, tests newly expected to fail, raised retries, weakened
assertions, added or introduced unawaited async or ineffective assertions, added or increased fixed waits, and added vacuous, empty or assertionless tests. Combine with `--pretty` for
indented output.

## Exit codes

| Code | When                                                                                                     |
| ---- | -------------------------------------------------------------------------------------------------------- |
| 0    | The command finished without triggered `--fail-on` gates.                                                |
| 1    | At least one `--fail-on` category matched findings in `audit` or `diff`, or `hook git` refuses a commit. |
| 2    | The arguments were invalid, the output could not be written, or the scan crashed.                        |

`hook claude`, `hook cursor` and `hook gemini` answer their agent on standard output with exit code 0, and exit with 1
when they can't run, as these agents take 2 as an order to go on working.

These are the exit codes ESLint uses. A reader that stops early, as `| head` does, is not an error. Globs that match no
files are not an error either: the output is an empty inventory with a `no-files-matched` warning, and one line on
standard error says so.

`test-inventory audit` and `test-inventory diff` accept `--fail-on <categories>` (for example
`--fail-on focused,uncollected,unawaited,vacuous` or `--fail-on any`) to exit with code `1` when matching findings are
present. On raw JSON scans (`test-inventory`), diagnostics remain part of the output data with exit code `0`, or can be
checked programmatically:

```sh
npx test-inventory "tests/**/*.spec.ts" --framework playwright --output inventory.json
node -e "if (require('./inventory.json').summary.onlyCount > 0) process.exit(1)"
```

## Audit and local hooks

`test-inventory audit` discovers every supported test runner under `--root`, checks candidate test files on disk against
collected files, and prints a concise terminal scorecard (`--format text`, or `--format json` / `--format sarif`) covering
uncollected test files, `.only` focus, unawaited async assertions, vacuous assertions, assertions that can't fail their
test, empty or assertionless active tests, disabled tests without reasons, fixed sleeps and scanner errors. The time
that hooks shared by several tests wait is counted once, apart from the waits of the tests. A `todo` test, or a comment
above a skipped one, counts as a reason. Files `.gitignore` leaves out are not looked at. When a config
can't be read without running it, the test files of its package are listed apart (`unknownFiles` in JSON): the scan can't
tell whether they run, so they don't count as `uncollected`.

`test-inventory init-hooks` installs hooks for Claude Code (`.claude/settings.json`), Cursor (`.cursor/hooks.json`),
Gemini CLI (`.gemini/settings.json`) and git's `pre-commit` (in `.husky`, or the hook folder git uses, also in a linked
worktree or with `core.hooksPath`). Pass `--target claude|cursor|gemini|git|all` (auto-detected by default),
`--fail-on <rules>` to look for other [findings](/guide/diff#findings-that-can-hide-a-failure), and `--dry-run`. It
replaces the hooks an earlier version installed and keeps every other hook. It writes nothing when one of them can't be
installed.

The hooks run `test-inventory hook <claude|cursor|gemini|git> [--root <dir>] [--fail-on <rules>]`:

- For an agent, it notes the working copy when a session starts. When the agent finishes an answer, it compares the
  working copy with that start, so a change the agent already committed counts too. Each finding goes back to the agent
  once: it can undo the change, or keep it and tell you why. The scan is skipped when nothing but docs or styles changed.
- For an agent, it also reads each shell command before it runs, and refuses a `git commit` that skips the git hooks with
  `--no-verify` or `-n`. The agent is told to commit without it and to ask you if the hooks must be skipped. It is a guard
  against the easy way out, not a sandbox: a script or an alias that does the same isn't seen.
- For git, it compares the staged files with the last commit and refuses the commit while there is a finding.

When the session's branch is switched, reset or rebased, the comparison starts over from the last commit, so the changes
of another branch don't count as the agent's. Amending a commit doesn't start it over. A pull that fast-forwards isn't told
apart from the agent's own commits.

What a session started from is kept in `.git/test-inventory`, away from your index and objects, and removed after two
weeks.

## Explain one file

Run `test-inventory explain tests/orders.test.ts` to see whether each detected runner selects that path.
`--root` sets the project folder. `--ignore` and `--framework` may be repeated. `--format json` returns
the same evidence as `explainFile()`. A path is literal, including brackets. The file must be inside the project.
The result lists known settings, the config or Node script manifest when available, and a next step.
`collected` means selected by the runner's static file rules. Runtime filters can still leave tests out.
`excluded` and `unknown` may both have declarations. Reading the source alone cannot establish selection.
`ignored` means the scanner skipped the path. A missing file or an undetected runner gets a separate explanation.

The `fixed-waits` gate on `audit` and `diff` includes shared hooks once each. Per-test counts stay separate.

## Framework

Without `--framework`, the scan takes the runner the project uses: the one whose package, `@playwright/test`, `vitest`,
`jest`, `mocha`, `cypress`, `@wdio/cli`, or for Jasmine `jasmine` or `karma-jasmine`, a `package.json` in the root or a
folder below it lists, or whose config file is there: `playwright.config.*`, `vitest.config.*`, `jest.config.*`,
`.mocharc.*`, `spec/support/jasmine.*`, `jasmine.json`, `cypress.config.*`, `wdio.conf.*`, or a `jest` or `mocha` key in `package.json`;
for node:test, a `package.json` script that runs `node --test`, or a `node.config.json`; for Bun, a script that runs
`bun test`, or a `bunfig.toml` with a `[test]` table. Direct imports and CommonJS requires of `node:test` or
`bun:test` in test paths also identify those runners, even with renamed bindings. The scan skips fixture, example
and build folders for import discovery and ignores type-only imports. A runner's file rules still decide selection.
A `vite.config.*` alone doesn't count, as Vite apps without Vitest have one, and `node_modules` is left out. Only when
nothing is found there are the `package.json` files above the root read, as a monorepo may list its runner once at the
top.

When the project uses several runners, such as Playwright for end-to-end tests and Vitest for unit tests, pass `--all`
to scan every detected runner in one command (or pass `--framework` once per runner):

```sh
git diff --name-only origin/main... | npx test-inventory --all --related - --format commands
```

Without `--all` or `--framework`, when the project uses several runners or none of them, the command stops with exit
code 2 and names what it found.

## Framework version

Some syntax depends on the framework version: `test.fail.only` needs Playwright 1.49, the `lock` option 1.63, and
Vitest 5 removed `describe.sequential`, and Jest 30 added `%$` to `.each` titles. The version is read from the project,
in this order:

1. `node_modules/@playwright/test/package.json`, `node_modules/vitest/package.json`, `node_modules/jest/package.json`,
   `node_modules/mocha/package.json`, `node_modules/cypress/package.json`, `node_modules/@wdio/cli/package.json`, or for
   Jasmine `node_modules/jasmine-core/package.json`, else `jasmine`'s.
2. `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock` or `bun.lock`.
3. The version in `package.json`.

Each is looked for in the root, then in each folder above it, as a package in a monorepo may be installed or locked at
the top. When none of them has the framework, as in a monorepo whose root leaves it to a package such as `code/`, the
shallowest `package.json` below the root that declares it and holds scanned files is used instead, outside
`node_modules`, and its folder is read in the same order. For node:test, the version is the Node.js version the project
pins: the first of `.node-version`, `.nvmrc`, Volta's `node` in `package.json` and `engines.node`, in the root, then in
each folder above it; a pin without a minor, such as `24`, is a range, and so is `engines.node`, of which the newest
version it names counts, and never one older than 22.0. For Bun, it is the first of `.bun-version`, `packageManager`
and `engines.bun` in `package.json`, in the root, then in each folder above it, else the version of `@types/bun` or
`bun-types`, read as above. `--framework-version` overrides all of them. The version ends up
in `frameworkVersion` in the output.

When `package.json` gives only a range, such as `^4.0.0`, `frameworkVersion` is the lowest version in it, the rules of
the newest release in that major apply, and an `approximate-framework-version` warning names the range and the file.
When nothing is found, `frameworkVersion` is `null`, the rules of the newest supported version apply, and an
`unknown-framework-version` warning says so.

## Large suites

Test files are read one at a time, and the syntax tree of each is dropped before the next. A module they import, such as
a page object, is read once and kept with its syntax tree until the scan ends, as many tests share it. The JSON is
written one record at a time. Memory therefore grows with the number of records and with the size of the project's code
that the tests import, not with the size of the test files.
