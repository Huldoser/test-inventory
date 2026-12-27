---
name: test-inventory
description: Reads JavaScript and TypeScript tests from source without running them. Use to find skipped, focused, empty or assertionless tests and their reasons, to check whether a change removed, skipped or weakened tests, to find which tests a changed file can affect and the commands that run them, or to audit a test suite. Works with Playwright, Vitest, Jest, Mocha, Jasmine, Cypress, WebdriverIO, node:test and Bun.
license: MIT
---

# test-inventory

`test-inventory` parses test files and configs and prints what they declare. It runs no project code, so it is fast and
safe, and it can't say whether a test passes. It needs Node.js 22.12 or newer. Run it from the project's root; it finds
the runners and their configs itself.

## Pick the command

| Question                                    | Command                                                                                         |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Is anything wrong with this suite?          | `npx test-inventory audit`                                                                      |
| Did this branch weaken the tests?           | `npx test-inventory diff --git origin/main --all --fail-on any`                                 |
| Did the staged changes weaken them?         | `npx test-inventory diff --git HEAD --staged --all --fail-on any`                               |
| Which tests are off, and why?               | `npx test-inventory --all --state skip --state fixme --fields fullName,condition,reason`        |
| Which tests can these changed files affect? | `git diff --name-only origin/main... \| npx test-inventory --all --related - --format commands` |
| Where are the tests about limit orders?     | `npx test-inventory --all --grep "limit order" --fields fullName,relativeFilePath,lineStart`    |

`--all` scans every runner of the project. Use `--framework <name>` for one of them, and quoted globs, as in
`npx test-inventory "tests/**/*.spec.ts" --framework playwright`, to pick files. `npx test-inventory --help` lists the
rest.

## Keep the output small

A scan of a whole suite can be megabytes of JSON. Always pass filters and `--fields`, or write the scan to a file with
`--output inventory.json` and query that. For counts, read `summary` only.

## Read the answer

- Check `diagnostics` before saying that nothing was found: a file that doesn't parse has no tests in the output. Name
  the files with an `error` in your answer.
- `state` is `active`, `skip`, `fixme`, `todo` or `expectedToFail`. A test that is expected to fail does run.
- When `isConditional` is true, the state holds only under `condition`. Quote the condition and don't call the test
  skipped.
- `reason: null` means that the code gives no reason. Don't make one up.
- The tests that `--related` gives can be affected. That doesn't prove that they cover the change.
- `diff` can't judge a changed expected value or a new mock. Review those yourself.

## When you change tests

Make a failing test pass by fixing the code, or the test when the test is wrong. Don't skip or delete it, and don't
loosen an assertion, unless the user asked for that. Before you finish, run
`npx test-inventory diff --git HEAD --all --fail-on any`, and explain each finding you keep.

## Set up more, when the user asks

- Hooks that check this after each answer and before each commit, for Claude Code, Cursor, Gemini CLI and git:
  `npx test-inventory init-hooks`. It changes the project's settings files, so show `--dry-run` first.
- An MCP server with the same answers as tools:
  `claude mcp add --scope project test-inventory -- npx -y test-inventory-mcp@latest`.

Docs for agents: https://huldoser.github.io/test-inventory/llms.txt
