---
'test-inventory': minor
---

Make the hooks harder to get around, judge removed and weakened tests more closely, and read configs in subfolders:

- `init-hooks` also installs a hook that refuses a `git commit` with `--no-verify` or `-n` before an agent runs it, in Claude Code, Cursor and Gemini CLI. Run `init-hooks` again to add it. The git hook no longer mentions `--no-verify`, hooks above the root are recognized, comments in the settings files are kept, and switching, resetting or rebasing the branch during a session no longer blames the agent for the changes that came with it.
- Assertions in a function that nothing in the test uses no longer count, and an assertion that stops before its matcher, as `expect(order).not;`, counts as vacuous. The vacuous, unawaited and ineffective assertions of a helper are also counted in a test that has assertions of its own.
- A removed test is a finding also when an unrelated test took its place, or when only one of several modules it depends on was deleted. SARIF output leaves out the removals that `--fail-on removed` does; pass `deletedFiles` to `formatDiffSarif()`.
- `guardrails` compares coverage thresholds for each scope and follows constants, notices workflow steps that are switched off or may fail, doesn't report a renamed workflow or script, and leaves out the files `.gitignore` does.
- `audit` counts the time shared hooks wait once, takes a comment above a skipped test for its reason and doesn't ask a `todo` test for one. Its SARIF output reports the test files no runner collects as `test-inventory/uncollected-test-file`. `formatSarif()` accepts an `AuditReport`.
- Without a config in the root, scans read the configs of Jasmine, Cypress, WebdriverIO and Bun in the folders below it, each as a project of its own.
- Renaming a describe, or a title written as a template without expressions, no longer changes `dependencyHash`. Scans saved with 0.20 can't be compared by hash with new ones.
- Add `schema/audit-v1.json`, `parseDiffFailOn()`, `packageManager: 'auto'` with `root` in `runCommands()`, and the types `ProjectRecord`, `SettingSource` and `Step`.
- The repository is a Claude Code plugin with a skill: `/plugin marketplace add Huldoser/test-inventory`, or `npx skills add Huldoser/test-inventory` for other agents.
