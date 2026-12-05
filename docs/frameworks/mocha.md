---
description: Scan Mocha tests without running them, interpret the inventory, and check Mocha syntax and limitations.
prev: false
next:
  text: Mocha examples
  link: /frameworks/mocha-examples
---

# Mocha

This guide covers **Mocha 10.0 or newer**. You need Node.js 22.12 or newer to run test-inventory and an
existing JavaScript or TypeScript test suite. The scanner reads your source without executing your tests or starting
a browser. These are minimum supported versions; [CI comparisons](/guide/runners#checked-in-ci) list tested versions.

[Choose another framework](/frameworks/) · [Use an AI client](/guide/agents)

## Install

<!--@include: ../guide/getting-started.md#install-->

## Scan your suite

Run from the folder containing your project's `package.json`:

```sh
npx test-inventory --framework mocha --pretty --output inventory.json
```

To select files explicitly, use quoted globs. This example matches the `fix-gateway` fixture used below;
adjust the globs to your suite's layout:

<!-- scan: fix-gateway -->

```sh
npx test-inventory "test/**/*.spec.js" --framework mocha --output inventory.json
```

The command replaces `inventory.json` once the new output is complete. It does not change your test files.

## Check the result

<!--@include: ../guide/getting-started.md#check-result-->

## Find skipped tests

```sh
npx test-inventory --framework mocha --state skip --fields fullName,state,condition,reason --pretty
```

This uses the same file selection as the first scan. If you supplied globs, `--root` or `--framework-version`,
repeat those options here.

This selects source declarations marked skip; it is not a report of a test run.
See [query recipes](/guide/recipes) for other inventory queries.

## Example

<!--@include: ../guide/examples.md#example-mocha-->

Other Mocha examples: [Puppeteer on Mocha](/frameworks/mocha-examples#puppeteer-on-mocha).

## Configuration and limits

The scan reads the first `.mocharc.cjs`, `.js`, `.mjs`, `.yaml`, `.yml`, `.jsonc` or `.json` in the root or an
ancestor, combined with the nearest `package.json` `mocha` key. List options such as `spec`, `extension` and
`ignore` are joined; other file values win. Without either config, Mocha's defaults apply.

Explicit scan globs count as supplied specs, less `ignore`, because project scripts often pass Mocha its files.
Without globs, the scan reads those scripts: a package.json script that starts Mocha, also through `nyc` or `c8`, as
`nyc mocha --recursive 'src/**/*.spec.ts'`, runs the files its command line names, with the `.mocharc` found from the
script's folder, as Mocha starts there. For example, a root script running `mocha 'test/**/*.spec.js'` collects
`test/orders.spec.js`. It leaves out `test/quotes.cjs` unless another script or an explicit config entry selects it.
Mocha combines command-line and configured specs, extensions, preloaded files and ignores. For example,
`--extension cjs` with `extension: ['js']` selects both extensions. A script's `--no-recursive` overrides
`recursive: true`. An existing path such as `specs/[orders].js` selects that literal file before glob expansion.

Mocha reads comma-separated extension and preload lists, including preloads given as a module path without its
extension or as a directory with an index file. Both `ignore` and `exclude` apply to the path each spec produces.
A [GitHub Actions step](/reference/output#configs) can also select a Mocha config with `--config`.
Extensionless preloads are also discovered when the project root is a directory link.
Glob lookup follows Mocha's character classes and extended patterns. From Mocha 11, a single-character class such as
`[a]` also participates in Mocha's extension lookup when the named path does not exist; Mocha 10 reads it, and braces
that expand to several patterns, as wildcards.
Ignore and exclude patterns support negated character classes such as `test/[!a].js` and extended patterns such as `test/!(orders).js`.
They tell upper from lower case on every system, as Mocha does, so `test/*.LEGACY.js` doesn't leave out
`test/fills.legacy.js`, even on macOS and Windows, and `test/[[:lower:]]*.js` doesn't leave out `test/Orders.spec.js`.
A spec follows the system the scan runs on, as Mocha does. On Linux it tells upper from lower case. On macOS and
Windows, a path such as `test/ORDERS.spec.js`, or the part of a glob without wildcards, such as `TEST/` in
`TEST/*.spec.js`, finds a file in any case, as their file systems do; from Mocha 11, wildcards ignore case there too,
so `test/[a-z]*.js` also runs `test/Orders.spec.js`. A project whose specs depend on case can list different files on
Linux than on macOS or Windows, as Mocha runs different files there.

A file can assign a custom registration method to a Mocha function. For example, a call to `it.cond` follows the
inline function the file assigned to `it.cond` and binds the supplied test title and condition.

The config's `timeout`, `retries` and `forbid-only` are read. Runtime or package-provided settings remain unknown.
`this.skip()` is read from source; whether a conditional call actually skips a test needs a run.

::: details Exact file selection

<!--@include: ../reference/output.md#files-mocha-->

:::

## Supported syntax

<!--@include: ../reference/syntax.md#syntax-mocha-->

The [shared syntax rules](/reference/syntax#in-every-runner) also apply.

## Next

- [Shared limits](/guide/limits): imports, generated tests, conditions and dependency coverage.
- [Key concepts](/guide/concepts): counts, states, IDs and hashes.
- [Output reference](/reference/output) and [diagnostics](/reference/diagnostics): interpret every field and warning.
- [CLI](/guide/cli), [library](/guide/library) and [MCP](/guide/agents): use the same inventory through each interface.
- [Compare with Mocha](/guide/runners#mocha-s-list): differences from runner collection and execution reports.
