---
description: Scan Jest tests without running them, interpret the inventory, and check Jest syntax and limitations.
prev: false
next:
  text: Jest examples
  link: /frameworks/jest-examples
---

# Jest

This guide covers **Jest 27.0 or newer**. You need Node.js 22.12 or newer to run test-inventory and an
existing JavaScript or TypeScript test suite. The scanner reads your source without executing your tests or starting
a browser. These are minimum supported versions; [CI comparisons](/guide/runners#checked-in-ci) list tested versions.

[Choose another framework](/frameworks/) · [Use an AI client](/guide/agents)

## Install

<!--@include: ../guide/getting-started.md#install-->

## Scan your suite

Run from the folder containing your project's `package.json`:

```sh
npx test-inventory --framework jest --pretty --output inventory.json
```

To select files explicitly, use quoted globs. This example matches the `settlement-service` fixture used below;
adjust the globs to your suite's layout:

<!-- scan: settlement-service -->

```sh
npx test-inventory "src/**/*.test.js" "src/__tests__/*.js" "tests/**/*.test.js" --framework jest --output inventory.json
```

The command replaces `inventory.json` once the new output is complete. It does not change your test files.

## Check the result

<!--@include: ../guide/getting-started.md#check-result-->

## Find skipped tests

```sh
npx test-inventory --framework jest --state skip --fields fullName,state,condition,reason --pretty
```

This uses the same file selection as the first scan. If you supplied globs, `--root` or `--framework-version`,
repeat those options here.

This selects source declarations marked skip; it is not a report of a test run.
See [query recipes](/guide/recipes) for other inventory queries.

## Example

<!--@include: ../guide/examples.md#example-jest-->

Other Jest examples: [Puppeteer on Jest](/frameworks/jest-examples#puppeteer-on-jest).

## Configuration and limits

The scan reads the root `jest.config.*`, otherwise `package.json`, plus configs named in `projects`. A file they leave
out, or that a root config the scan can't read may not run, also runs when a package.json script in its folder or above starts Jest with a config that takes it: the one the
script passes with `--config`, else the one Jest finds where the script starts, both read from their own folder.
A [GitHub Actions step](/reference/output#configs) can also select a config with `--config` or `-c`.
From Jest 30, a string-valued `jest` key names a config file. Multiple configs in the same folder produce a
`config-value-unknown` warning because Jest refuses them. With no root config, Jest's defaults apply.
`injectGlobals` and supported run settings are read.

During discovery, `jest --runTestsByPath tests/orders.spec.js` selects that exact file from the package script's
working directory if the Jest config accepts it. A literal `cd desk && jest` starts Jest in `desk`. Multiple scripts can select different files with the same config. A plain
`jest` script still selects the full configured set. See [package script file filters](/reference/output#configs).

A config built with next/jest, as the [Next.js Jest guide](https://nextjs.org/docs/app/guides/testing/jest) writes
it, is read: `createJestConfig(config)` or `nextJest(options)(config)` gives the config, or what a function given
returns, with the mocks next/jest maps styles, images, fonts and `server-only` to, and with `/node_modules/` and
`/.next/` left out of the test files. A config that changes what `createJestConfig()` returns, or a wrapper from
another package, is not worked out. A package `preset` is not read;
if it may select files and neither `testMatch` nor `testRegex` is set explicitly, `config-value-unknown`
reports that Jest's defaults are used. A local preset path is read.

A config Jest refuses, such as one excluding `js` from `moduleFileExtensions` or naming nonexistent `roots`,
is read as written. Assigning its properties one by one, such as `module.exports.testMatch = [...]`, is not read.
`moduleNameMapper`, `modulePaths` and `moduleDirectories` are followed for imports and dependency hashes;
runtime mappings that cannot be worked out are left out. A name `moduleNameMapper` maps to an installed package, such
as `identity-obj-proxy` for styles, is left out as an imported package is.

`jest.setTimeout()` and `jest.retryTimes()` inside tests, hooks or functions are not read.
Tests registered by functions that setup files put on `globalThis`, or packages such as `babel-plugin-tester`,
can be missing without a diagnostic when the call does not look like a test.
Flow annotations cannot be parsed, even if Babel would compile them before Jest runs; those files get
`parse-error` and their tests are missing.

::: details Exact file selection

<!--@include: ../reference/output.md#files-jest-->

:::

When a local preset is missing, Jest cannot start. Config-based discovery then returns no test files; explicit
globs retain the declarations with empty `projects` and a `file-not-run` diagnostic.

When Jest rejects a table or cannot format a row title, `test.each` registers one test with the title as written.
Its original callback and timeout are unused. With `describe.each` the same error prevents the whole file from loading.
For example, on Jest 29 a title containing `$desk.name` fails to format if a row sets `desk` to `null`.
Jest 30 renders that value as `null`.

On a valid table, ordinary `test.each` registers one fallback test if the callback is missing or null.
Concurrent and failing tests register each row and invoke the callback when the row runs. Skipped tables
use the ordinary binding from Jest 28. In Jest 27 they use the concurrent binding. A non-null, non-callable
value such as a number lets Jest register every row with its timeout, and invoking that value throws.

## Supported syntax

From Jest 28, a test or suite title can be a string, a number, `undefined`, or a named function or class.
Jest uses the function's name even when the declaration passes it through a local alias. For a title such as
`book.post`, a local object method `post() {}` gives the title `post`, while `post: function routeOrder() {}`
gives `routeOrder`. The scanner reads a local class's static fields and methods, prototype methods, and a
function or class's `.name` property. A static field takes precedence over a method with the same name
even when the method appears later in the class. An inherited method supplies its original name.
Passing `Book.prototype.constructor` normally supplies the class's own title. An invalid title prevents
the entire file from loading, including when its declaration is skipped. `test.todo` requires a string in every
supported version. In Jest 27 ordinary tests and table titles also require strings.

Calling `test()`, `test.todo()`, or `describe()` with no arguments prevents the file from loading.
From Jest 28, `test.each([1, 2])()` registers one failing test named `undefined`.
The concurrent and failing variants register both rows with that name.

<!--@include: ../reference/syntax.md#syntax-jest-->

The [shared syntax rules](/reference/syntax#in-every-runner) also apply.

## Next

- [Shared limits](/guide/limits): imports, generated tests, conditions and dependency coverage.
- [Key concepts](/guide/concepts): counts, states, IDs and hashes.
- [Output reference](/reference/output) and [diagnostics](/reference/diagnostics): interpret every field and warning.
- [CLI](/guide/cli), [library](/guide/library) and [MCP](/guide/agents): use the same inventory through each interface.
- [Compare with Jest](/guide/runners#jest-s-list): differences from runner collection and execution reports.
