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

# Compare two commits and write SARIF 2.1.0 findings
test-inventory diff --git v1.0.0 HEAD --format sarif --output test-diff.sarif
```

`--git` reads the committed tree via `git ls-tree` and `git cat-file --batch` into a temporary directory outside the
project (skipping symlinks and submodules) and deletes it when done. It accepts scan options such as `--all`, `--pattern`,
`--framework`, `--root`, `--ignore`, `--expand-cases`, `--test-package` and `--assertion-helper`. Saved `--all`
workspace scans can also be compared directly with `test-inventory diff base-workspace.json head-workspace.json`.

Use the same framework, root, patterns, filters and `--expand-cases` setting for both scans.
Save the scans before changing revisions. Do not use `--fields` or `--format jsonl`: the diff needs complete records.
Exit code `0` means the comparison finished without triggered `--fail-on` gates; `1` means `--fail-on` matched at least
one finding (`focused`, `newly-skipped`, `removed`, `assertions-weakened`, `vacuous`, `unawaited`, `fixed-waits`,
`empty`, `no-assertions`, `uncollected`, `guardrails` or `any`); `2` means an invalid argument, unreadable input or
output, or invalid inventory.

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

| Kind                                 | Meaning                                                                                                                                                                                                                                                                                                    |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `added`, `removed`                   | No matching record on the other side.                                                                                                                                                                                                                                                                      |
| `moved`, `renamed`                   | A matched test changed file, or changed title or suite path.                                                                                                                                                                                                                                               |
| `bodyChanged`, `dependenciesChanged` | The corresponding hash changed, or the test reaches a different group of module patterns. Plain string literal title renames leave `dependencyHash` unchanged; dynamic or imported title expressions remain tracked.                                                                                       |
| `newlySkipped`, `reEnabled`          | Active or expected-to-fail became skip, fixme or todo, or the reverse. Conditions remain in the records; this does not prove the condition held.                                                                                                                                                           |
| `stateChanged`, `tagsChanged`        | The declared state or the set of tags changed.                                                                                                                                                                                                                                                             |
| `assertionsWeakened`                 | The test lost all recognized assertions, lost half or more of its specific assertions, introduced an unawaited async assertion, gained a vacuous assertion (including bare `expect(x)` without a matcher), or replaced specific assertions with weak assertions such as `toBeDefined()` or `assert.ok(x)`. |
| `metadataChanged`                    | Other metadata changed, such as timeout, retries, focus, reasons, conditions or assertion counts. Assertion-call presence is compared when both scans can determine it.                                                                                                                                    |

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
When `--git` scans git trees directly, it inspects candidate test files on disk, `package.json` test scripts, Vitest/Jest
coverage thresholds, `forbidOnly` settings and `.github/workflows/*.yml` files so tests quietly hidden via config or
script edits are surfaced alongside test-record diffs.

## Hash compatibility and incomplete scans

Hashes are comparable across releases within the same canonical hash epoch (`0.18.0` and newer compatible `x.y.z`
releases). Across incompatible hash epochs (or pre-`0.18.0` versions), the diff still
matches ids and compares state, tags and other metadata, but disables hash comparisons and rename matching, sets
`hashesComparable: false`, and adds a warning.

A scan with errors adds a warning: missing tests can look like additions or removals. An unreadable or partial scan
cannot establish that a test was deleted. Inventories from different frameworks, with duplicate test ids, or not
matching the complete schema v1 format are refused. Complete records saved before `dependencyGlobs` was added are read with an empty list. Older scans without `fixedWaits` or project `recording` read those fields as null, and older scans without `assertionCount`, `weakAssertionCount`, `vacuousAssertionCount` or `unawaitedAssertionCount` read them as 0 and skip assertion-count and fixed-wait comparisons when tool versions differ or `fixedWaits` is null.

## Library and schema

Use `diffInventories(before, after)`, `diffWorkspace(before, after)`, `diffGit(options)`, `diffWorkspaceGit(options)`,
`formatDiffMarkdown(diff)` and `formatDiffSarif(diff)` from the library. Neither mutates the inventories.
The [library reference](/guide/library#diffinventories) includes their types. The diff formats have their own schemas,
exported as `test-inventory/schema/diff-v1.json` and `test-inventory/schema/workspace-diff-v1.json`; `schemaVersion: 1`
in a diff refers to those formats, not the inventory format.

Markdown escapes titles and paths as text. To put the report in a pull request, let a workflow with write permission
post the saved report. For forks, keep scanning in an unprivileged pull-request workflow, then have a separate
`workflow_run` workflow validate its originating repository and run before reading the report as data. Never execute
code or shell text from that artifact. A sticky comment can be updated using a fixed marker and the comment id;
posting and permissions remain the workflow's responsibility.
