---
description: Give AI coding agents a project's tests with the test-inventory MCP server, the command line or the docs as plain text.
---

# AI agents

For tool selection, pagination and interpretation rules, start with the [compact agent reference](/guide/agent-reference).
The [generated MCP tool reference](https://github.com/Huldoser/test-inventory-mcp/blob/main/docs/tools.md) provides
argument types, defaults, bounds and complete request/response examples.

Coding agents ask the questions about tests that people do: which tests cover limit orders, which are skipped on
WebKit and why, whether a change left a `.only` behind, which tests a change can affect. test-inventory answers them from the source code, so an agent
gets the answer without running the suite.

## MCP server

[test-inventory-mcp](https://github.com/Huldoser/test-inventory-mcp) is a
[Model Context Protocol](https://modelcontextprotocol.io) server built on test-inventory. Agents in Claude Code,
Cursor, VS Code and other MCP clients call its tools instead of running commands. It reads the test files, runs no
code from the project, never modifies project files and opens no network connections (`diff_tests` materializes the
requested git ref into a temporary folder outside the project and deletes it when done).

Those promises describe the running server. `npx` may download packages during installation, and the MCP client may
send tool answers to its model provider. Read the server's [security boundaries](https://github.com/Huldoser/test-inventory-mcp#security)
before scanning private code.

In Claude Code, from the project folder:

```sh
claude mcp add --scope project test-inventory -- npx -y test-inventory-mcp@latest
```

`--scope project` saves the server in `.mcp.json`, so everyone who works on the project gets it. By default every tool
auto-discovers all supported runners in the workspace (`playwright`, `vitest`, `jest`, `mocha`, `jasmine`, `cypress`,
`webdriverio`, `node` or `bun`) and scans the files their configs run. To narrow a call, pass `framework` or
`frameworks` per call (or `--framework <name>` at startup). Globs pick files explicitly, as on the
[command line](/guide/cli). The setup for Cursor and VS Code, the options and the security notes are in the server's
[README](https://github.com/Huldoser/test-inventory-mcp#setup).

### Verify and try it

Open the client's MCP server list and confirm that `test-inventory` is connected. In Claude Code use `/mcp`, then ask:

> Use test-inventory to summarize this project's tests. If there are scan errors, show the diagnostics.

The agent should call `test_summary` and report counts for the intended project and framework. Next, try:

> List tests marked skip or fixme, with their conditions and reasons.

> Which tests should I run after changing `pages/orders-blotter.ts`?

> Did my branch skip, remove, or weaken any tests compared to `origin/main`?

Conditional states do not prove a test was skipped in a run, and expected-to-fail tests execute. See
[key concepts](/guide/concepts) before treating these counts as execution results. If tools are missing or a path is
refused, use the server's [troubleshooting steps](https://github.com/Huldoser/test-inventory-mcp#troubleshooting).

| Tool               | Answers                                                                                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `audit_tests`      | Suite health and uncollected files. Select one category and follow `nextCursor` for more findings.                                                                     |
| `test_summary`     | Combined and per-runner counts across the workspace by state, tag and annotation, optional `groupBy` (`runner`, `file`, `tag`, `project`), and commands for `related`. |
| `find_tests`       | Tests across the workspace matching states, tags, title text, changed files (`related`), projects, `.only` or missing reasons, stamped with `framework`.               |
| `get_tests`        | Complete `TestRecord` objects (stamped with `framework`) and diagnostics for up to 20 ids; overflow ids return in `remaining`.                                         |
| `scan_diagnostics` | Scan diagnostics across the workspace, such as parse errors, unreadable configs or uncollected files.                                                                  |
| `diff_tests`       | Unified git revision diff (`baseRef` vs live working tree / `"WORKTREE"` or `headRef`) or saved JSON diff (`before`, `after`), including `guardrails` and dirty hints. |
| `get_run_commands` | Runner commands across the workspace for the test files a change (`related`) can affect, with configs, projects, files and caveats.                                    |

The tests have the keys of the [output](/reference/output). Each scan-tool call reads the files again, so answers follow the
agent's edits. `related` takes the files a change touches, as `git diff --name-only` writes them, and keeps the tests
whose [`dependencies`](/reference/output#tests) include one of them, as [`--related`](/guide/cli#tests-a-change-can-affect)
does on the command line. Every scan tool also takes `expandCases`, which lists each case of a `.each` or `.for` table and
each pass of a loop as its own test, with the name the runner gives it, as `--expand-cases` does, `testPackages`,
which recognizes custom wrapper packages exporting test functions, as `--test-package` does, and `assertionHelpers`,
which counts custom assertion helper calls (bare names, exact member chains or `*.method` wildcards) toward
`assertionCount` and `hasAssertionCall`, as `--assertion-helper` does.

The setup command requests npm's latest published MCP version. Check your client's tool list for the tools and arguments it supports. Unknown arguments return an error.

`diff_tests` compares any git commit, branch or tag (`baseRef`) against the live uncommitted working tree (`headRef`
omitted or `"WORKTREE"`) or against another ref (`headRef`), using `git` in read-only mode to materialize committed
trees into an OS temp directory outside the project (warning in `hint` if uncommitted working-tree edits were excluded
by an explicit `headRef`).

`diff_tests` also compares saved single-runner or workspace JSON scans when `before` and `after` paths inside the
server's project are passed instead of `baseRef`, supporting `limit` and `cursor` for pages. Save complete JSON
inventories with matching roots, patterns, filters and case expansion. See [Compare inventories](/guide/diff).

## Plugin and skill

The repository is also a plugin with a skill, which tells an agent when to use the command line, how to keep its output
small and how to read it. In Claude Code:

```text
/plugin marketplace add Huldoser/test-inventory
/plugin install test-inventory@test-inventory-plugins
```

The same skill installs into the other agents that read `SKILL.md` files, such as Cursor, Codex and Gemini CLI:

```sh
npx skills add Huldoser/test-inventory
```

Neither installs the MCP server or the hooks. The skill suggests both, and each has its own command on this page.

## Local agent hooks

Because MCP tool calls are optional, an AI coding agent trying to make a build green can skip calling an audit tool
after weakening or skipping a test. Hooks run without being asked. Install them for Claude Code
(`.claude/settings.json`), Cursor (`.cursor/hooks.json`), Gemini CLI (`.gemini/settings.json`) and git's `pre-commit`:

```sh
npx test-inventory init-hooks
```

When the agent finishes an answer, the hook compares the tests with the start of its session, including what it has
committed since. If a test was skipped, removed or checks less, the agent gets the list and goes on working. It hears of
each finding once, so a change you asked for doesn't hold it up; it is told to explain such a change to you instead.
The pre-commit hook is stricter: it refuses the commit until the finding is gone. An agent can't step around it with
`git commit --no-verify`, as the hook also reads the commands the agent runs and refuses that one (`PreToolUse` in Claude
Code, `beforeShellExecution` in Cursor, `BeforeTool` in Gemini CLI). Run `init-hooks` again to add this to hooks an earlier
version installed.

This catches the usual ways to make a red test green. It is not proof: a changed expected value or a mock of the
code under test needs [a reviewer](/guide/diff#findings-that-can-hide-a-failure), and an agent that can edit the hook's
settings can remove it. Keep a check in [CI](/guide/ci) too. Details are in the
[command line reference](/guide/cli#audit-and-local-hooks).

## Command line

An agent with a shell can run the command line itself. The [filters](/guide/cli#filters) and `--fields` keep the
output to what the question needs:

<!-- scan: trading-web -->

```sh
npx test-inventory "tests/**/*.spec.ts" --framework playwright --state skip --state fixme --fields fullName,reason
```

A line in the project's `AGENTS.md`, or `CLAUDE.md` for Claude Code, tells agents when to use it:

```md
To find tests and their skip reasons without running them, use
`npx test-inventory "tests/**/*.spec.ts" --framework playwright` with `--state`, `--tag`, `--grep` and `--fields`.
To find the tests a change can affect, pass the changed files with `--related`; add `--format commands` for the
commands that run them.
Options: https://huldoser.github.io/test-inventory/guide/cli
```

## Docs as plain text

The docs are also published for agents to read:
[`llms.txt`](https://huldoser.github.io/test-inventory/llms.txt) lists the pages,
[`llms-full.txt`](https://huldoser.github.io/test-inventory/llms-full.txt) has all of them in one file, and each page
is available as Markdown at its address with `.md` added, such as
[`/guide/cli.md`](https://huldoser.github.io/test-inventory/guide/cli.md).
