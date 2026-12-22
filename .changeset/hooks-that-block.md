---
'test-inventory': minor
---

Make the agent and git hooks work, and judge weakened tests by what they check instead of how many assertions they have:

- Add `test-inventory hook <claude|cursor|gemini|git>`, which `init-hooks` now installs. The hooks from 0.19 ran `diff --fail-on`, whose exit code 1 no agent stops for. An agent now gets each change that weakens the tests back once, in the form it reads, compared with the start of its session, so a change it already committed counts too. The git hook checks the staged files instead of the working copy. Run `init-hooks` again to replace the old hooks. It also works in linked worktrees, sub-packages and with `core.hooksPath`, and writes nothing when one of the hooks can't be installed. `initHooks()` returns the `command` of each file instead of one for all.
- Add `specificAssertions` and `ineffectiveAssertionCount` to every test. `assertionsWeakened` now finds a single deleted assertion, an early `return`, `if (false)` and a `try` that ignores the error, and no longer reports merging assertions into `toEqual()`, moving them to another test or helper, or splitting a test. `toThrow()` without an argument and `toMatchObject({})` count as weak. Scans saved with 0.18 or 0.19 can't be compared by hash with new ones.
- Add `diffFindings()` and the `--fail-on` categories `ineffective`, `expected-to-fail` and `retries-raised`. `removed` no longer counts a test whose checks are in another test, or whose code was deleted with it.
- Add `diff --git <baseRef> --staged` and the `staged` option, and return `deletedFiles` from `diffGit()` and `diffWorkspaceGit()`.
- `audit` lists the test files of a package whose config it can't read under `unknownFiles` instead of reporting them as uncollected.
- Scan suites with shared helpers up to five times faster.
