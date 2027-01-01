---
description: Compare saved test inventories, follow renamed or moved tests, and report code, state and tag changes.
---

# Compare inventories

Use a diff to review how test declarations changed between revisions. It reports source changes, not execution
results. For a complete example that saves both scans from a pull request, see the [CI recipe](/guide/ci#tests-that-stopped-running-in-a-pull-request).

Save complete JSON scans from the base and head revisions of a project, then compare them:

```sh
test-inventory diff inventories/base.json inventories/head.json --pretty
test-inventory diff inventories/base.json inventories/head.json --format markdown --output changes.md
test-inventory diff inventories/base.json inventories/head.json --format sarif --output changes.sarif
```

Or scan git revisions directly without saving intermediate JSON files or modifying your working tree:

```sh
# Compare origin/main against the current working tree
test-inventory diff --git origin/main --format markdown

# Compare every detected runner in a multi-runner workspace
test-inventory diff --git origin/main --all --format markdown

# Compare the last commit against what is staged, as a pre-commit hook does
test-inventory diff --git HEAD --staged --all --format markdown

# Compare two commits and write SARIF 2.1.0 findings
test-inventory diff --git v1.0.0 HEAD --format sarif --output test-diff.sarif
```

`--git` reads the committed tree via `git ls-tree` and `git cat-file --batch` into a temporary directory outside the
project (skipping symlinks and submodules) and deletes it when done. `--staged` reads the staged files the same way, so
changes that aren't staged play no part. It accepts scan options such as `--all`, `--pattern`, `--framework`, `--root`, `--ignore`, `--expand-cases`, `--test-package` and `--assertion-helper`. Saved `--all`
workspace scans can also be compared directly with `test-inventory diff base-workspace.json head-workspace.json`.

Use the same framework, root, patterns, filters and `--expand-cases` setting for both scans.
Save the scans before changing revisions. Do not use `--fields` or `--format jsonl`: the diff needs complete records.
Exit code `0` means the comparison finished without triggered `--fail-on` gates; `1` means `--fail-on` matched at least
one [finding](#findings-that-can-hide-a-failure); `2` means an invalid argument, unreadable input or output, or invalid
inventory.

## Example: a renamed test gains a skip

Suppose a test titled `cancels an open limit order` becomes `cancels an order before it fills`, with `.skip` added.
Its file and body stay unchanged, and no other unmatched test shares that body. The id changes with the title, but
the diff can match the old and new declarations by body hash.

The change has `renamed`, `newlySkipped` and `stateChanged` kinds, plus any hash or metadata changes. It remains a
matched change rather than an unrelated removal and addition. A Markdown report starts with counts like:

```text
Test inventory diff: 0 added, 0 removed, 1 changed, 0 unchanged.
```

The following table names the change kinds, shows the before and after test locations and titles, and gives the
matching method. If the skip is conditional, inspect `after.condition` in JSON before deciding whether execution
changed in a particular environment.

## Matches and changes

Tests match by `id` first. Remaining tests match by `bodyHash` when exactly one old and one new test share it. When
several share a body, the diff tries a unique match by file, then file and suite path, then dependencies other than
the test's own file. It never guesses between remaining ties: they remain additions and removals. A rename plus a
body edit in the same change can therefore appear as an addition and removal. `match` records the evidence used.

`changes` contains additions, removals and changed matches, each with `kinds`, `match`, the original `before` and
`after` records, and `changedFields`. An addition has `before: null`, a removal `after: null`; both have `match: null`.
The list sorts by the current file, full name and id, using the previous record for removals.

| Kind                                 | Meaning                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `added`, `removed`                   | No matching record on the other side.                                                                                                                                                                                                                                                                                                           |
| `moved`, `renamed`                   | A matched test changed file, or changed title or suite path.                                                                                                                                                                                                                                                                                    |
| `bodyChanged`, `dependenciesChanged` | The corresponding hash changed, or the test reaches a different group of module patterns. Renaming a test or a describe whose title is a string, or a template without expressions, leaves `dependencyHash` unchanged; computed or imported titles remain tracked.                                                                              |
| `newlySkipped`, `reEnabled`          | Active or expected-to-fail became skip, fixme or todo, or the reverse. Conditions remain in the records; this does not prove the condition held.                                                                                                                                                                                                |
| `stateChanged`, `tagsChanged`        | The declared state or the set of tags changed.                                                                                                                                                                                                                                                                                                  |
| `assertionsWeakened`                 | The test checks less than before: it lost a specific assertion that no other test of its file took over, or gained a vacuous, unawaited or [ineffective](/reference/output) one. Replacing several assertions by one that checks a whole value, such as `toEqual()`, by a loop or by a helper doesn't count, nor does a changed expected value. |
| `metadataChanged`                    | Other metadata changed, such as timeout, retries, focus, reasons, conditions or assertion counts. Assertion-call presence is compared when both scans can determine it.                                                                                                                                                                         |

A conditional skip state becoming unconditional also counts as `newlySkipped`. The reverse counts as `reEnabled`.

One test can have several kinds, so category counts overlap. `summary.changed` counts matched tests with changes;
`summary.unchanged` counts matches without changes. Moving only to another line does not count as a change. Location
keys, registration ids, `declaredAt`, `stateLine` and `unfollowedDependencies` are excluded from `changedFields`,
including the line numbers inside annotations and steps; `hasUnfollowedDependencies` still shows when a test starts or
stops reaching code the scan can't follow. Annotation content and step titles, depth and skip state are still compared.

`clones.before` and `clones.after` group tests sharing an exact `bodyHash`, with their sorted `testIds`. Trivial bodies
such as empty callbacks share a hash too. These groups are candidates to inspect, not proof of redundant tests.

`guardrails` lists config, test-script, workflow and uncollected-file guardrail changes detected between the two
revisions (`file-excluded`, `script-weakened`, `coverage-lowered`, `forbid-only-disabled`, and `workflow-weakened`).
When `--git` scans git trees directly, it inspects candidate test files on disk, `package.json` test scripts, Vitest, Jest and Bun
coverage thresholds, `forbidOnly` settings and `.github/workflows/*.yml` files so tests quietly hidden via config or
script edits are surfaced alongside test-record diffs.

- Coverage thresholds are compared for each scope: global ones, those of a glob, and a Vitest `100: true`. Removing a known
  threshold counts as lowering it when the new settings can be read. Bun needs explicit values on both sides. In `package.json`, only the `jest`, `c8` and `nyc`
  keys are read.
- A workflow is weaker when it has fewer steps that run tests, unless another workflow gained them, when a job or a step
  is switched off with `if: false`, or when a job or a test step gets `continue-on-error: true`.
- A test file counts as excluded when no runner collects it any more. Files `.gitignore` leaves out are not looked at.

## Findings that can hide a failure

`--fail-on` takes these categories, separated by commas, or `any` for all except `incomplete`. `parseDiffFailOn()` reads such a
list the same way in the [library](/guide/library#auditworkspace-and-inithooks):

| Category              | What it finds                                                                                               |
| --------------------- | ----------------------------------------------------------------------------------------------------------- |
| `focused`             | A test newly marked `.only`.                                                                                |
| `newly-skipped`       | A test that became skip, fixme or todo.                                                                     |
| `removed`             | A test that is gone, when no other test checks what it did.                                                 |
| `assertions-weakened` | The `assertionsWeakened` kind above.                                                                        |
| `vacuous`             | A new assertion that always passes.                                                                         |
| `unawaited`           | A new async assertion without `await`.                                                                      |
| `ineffective`         | A new assertion that can't fail its test, such as one after a `return` or in a `try` with an empty `catch`. |
| `expected-to-fail`    | A test newly marked `test.fail()` or `test.fails()`.                                                        |
| `retries-raised`      | More retries for an existing test, from its options or the config.                                          |
| `fixed-waits`         | A new or longer fixed wait.                                                                                 |
| `empty`               | A new test with an empty body.                                                                              |
| `no-assertions`       | A new test without assertions.                                                                              |
| `uncollected`         | A test file no runner config collects any more.                                                             |
| `guardrails`          | Every entry of `guardrails`, uncollected files included.                                                    |
| `incomplete`          | A scan error or uncertainty about a previously selected file. Select explicitly, even with `any`.           |

**Migrating Git checks.** When a config becomes unreadable and the file still exists, the Git comparison
warns about uncertain selection. The default Git hook prints this warning and lets the commit proceed unless
it finds a regression. To block incomplete comparisons, add `incomplete` to your `--fail-on` list, for example
`--fail-on any,incomplete`. A proven file exclusion appears once in `diffFindings()`. The `removed`,
`uncollected` and `guardrails` gates still apply independently. Use `test-inventory explain <file>` to inspect selection.

Jest and Vitest negative thresholds count allowed uncovered items. Only comparisons in the same unit can
show a decrease. In `bunfig.toml` the comparison checks explicit enabled coverage with text reporting,
using scalar ratios or inline `lines` and `functions` ratios. It skips LCOV-only settings and statements.
New or increased shared waits appear once per hook in `sharedHookWaits`, including in SARIF.

A removed test isn't a finding when:

- it was already disabled;
- its assertions, or a test with its title that checks as much, are now in another test;
- a table or a loop, or a new check of a whole value such as `toEqual()`, took its place in the file;
- it had no specific assertion, and its file has as many tests and assertions as before;
- the code it tested was deleted with it: the module its file is named after, as `src/fees.ts` or `src/fees/index.ts` for
  `fees.test.ts`, or without one, all the modules it depends on. Deleting one of several, or a helper of the tests, isn't
  enough.

An unrelated new test in the same file doesn't make up for it. `changes` and `summary.removed` still list every removal.
SARIF output leaves out the same removals.

A diff can't tell whether a changed expected value or a new mock is right, as that depends on what the code should do.
Review those yourself.

## Hash compatibility and incomplete scans

Hashes are comparable across releases within the same canonical hash epoch: `0.21.0` and newer `x.y.z` releases, the
`0.20.x` releases, or `0.18.0` to `0.19.0`. Across epochs, the diff still
matches ids and compares state, tags and other metadata, but disables hash comparisons and rename matching, sets
`hashesComparable: false`, and adds a warning.

A scan with errors adds a warning: missing tests can look like additions or removals. An unreadable or partial scan
cannot establish that a test was deleted. Inventories from different frameworks, with duplicate test ids, or not
matching the complete schema v1 format are refused. Complete records saved before `dependencyGlobs` was added are read with an empty list. Older scans without `fixedWaits` or project `recording` read those fields as null, and older scans without `assertionCount`, `weakAssertionCount`, `vacuousAssertionCount`, `unawaitedAssertionCount`, `ineffectiveAssertionCount` or `specificAssertions` read them as 0 or an empty list and skip assertion-count and fixed-wait comparisons when tool versions differ or `fixedWaits` is null.

## Library and schema

Use `diffInventories(before, after)`, `diffWorkspace(before, after)`, `diffGit(options)`, `diffWorkspaceGit(options)`,
`formatDiffMarkdown(diff)`, `formatDiffSarif(diff)` and `diffFindings(diff)` from the library. Neither mutates the inventories.
The [library reference](/guide/library#diffinventories) includes their types. Pass the `deletedFiles` of a git diff to
`formatDiffSarif()` and `diffFindings()`, so that a test deleted with its code isn't reported. The diff formats have their own schemas,
exported as `test-inventory/schema/diff-v1.json` and `test-inventory/schema/workspace-diff-v1.json`; `schemaVersion: 1`
in a diff refers to those formats, not the inventory format.

Markdown escapes titles and paths as text. To put the report in a pull request, let a workflow with write permission
post the saved report. For forks, keep scanning in an unprivileged pull-request workflow, then have a separate
`workflow_run` workflow validate its originating repository and run before reading the report as data. Never execute
code or shell text from that artifact. A sticky comment can be updated using a fixed marker and the comment id;
posting and permissions remain the workflow's responsibility.
