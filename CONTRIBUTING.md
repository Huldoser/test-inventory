# Contributing

Thanks for helping. Bug reports with a short test file that shows the problem are the most useful contribution.

## Setup

Node.js 22.18 or newer (the scripts in `scripts/` run as TypeScript), then:

```sh
npm ci
npm test
```

Every test runs on every system; none is skipped. On Windows, the tests create symbolic links, which needs Developer
Mode turned on or a terminal run as administrator.

| Command                                               | Does                                                                                      |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `npm test`                                            | Builds `dist/`, then runs every test.                                                     |
| `npm run coverage`                                    | The tests with coverage. Every file in `src/` must stay at 100%.                          |
| `npm run typecheck`                                   | Type checks the sources, scripts and tests.                                               |
| `npm run lint`, `npm run format:check`                | Checks ESLint rules and formatting without rewriting files.                               |
| `npm run format`                                      | Rewrites files with Prettier; review the diff afterwards.                                 |
| `npm run schema`                                      | Regenerates `schema/v1.json` and `schema/diff-v1.json` from the inventory and diff types. |
| `npm run test:pack`                                   | Packs the package, installs it in a temporary project and uses it.                        |
| `npm run publint`, `npm run attw`, `npm run licenses` | Checks the package metadata, its types and the licenses of its dependencies.              |
| `npm run compare -- vitest 5.0.3`                     | Lists the fixture tests with a real runner and compares the list with the inventory.      |
| `npm run docs:dev`                                    | The docs site at localhost.                                                               |
| `npm run docs:build`                                  | Generates API docs and builds the site, checking page links.                              |
| `npm run corpus`                                      | Scans the open-source projects in `tests/compare/corpus.json` at their pinned commits.    |
| `npm run release -- --dry-run`                        | Checks and prints the steps of a release without changing anything.                       |

## How the code is laid out

- `src/types.ts` is the inventory format and `src/diff.ts` defines diffs. Their schemas are `schema/v1.json` and
  `schema/diff-v1.json`; tests fail when either generated schema is out of date.
- `src/frameworks/` reads Playwright, Vitest, Jest, Mocha, Jasmine, Cypress, WebdriverIO, node:test and Bun calls.
  `src/extract.ts` walks a file and `src/records.ts` turns what it found into records.
- `tests/fixtures/` holds realistic projects of a made-up trading app, one per common setup: Playwright end-to-end
  tests; Vitest in a Node.js service, React, Vue, browser mode and a monorepo; Jest and Mocha services and Puppeteer
  tests; Cypress E2E and component tests; WebdriverIO on Mocha and Jasmine; and Jasmine, node:test and Bun services.
  `tests/examples.ts` lists them, and `tests/golden/` holds their scan output. `tests/fixtures/syntax` holds one file per framework that uses every form
  the scanner reads, and one with the forms for which the runner refuses the whole file.

## Tests

- Name tests by the behaviour they check.
- New examples belong to the trading app: orders, quotes, portfolios, strategies. Keep them believable.
- When a change alters the output on purpose, update the golden files with `npx vitest run tests/golden.test.ts -u`
  and review the diff. CI never rewrites them.
- Every output a test produces is checked against the JSON Schema.

## Docs

The complete library example in `docs/public/examples/scan-skips.mjs` is downloadable and checked against its
walkthrough, the CLI output and the exported declarations. `tests/docs-workflows.test.ts` exercises that workflow,
including no files and incomplete imports. Use an `excerpt` suffix on illustrative code fences; it labels the block
and removes its copy button. Complete runnable fences keep their copy control.

The compact agent reference is prioritized in `llms.txt`. Keep essential links absolute and leave the full page
catalog in the Optional section. Compatibility notes describe feature introduction versions, not every patch fix.

The sidebar separates first-use guidance, tasks, explanation and reference. Keep those purposes distinct: explain
concepts in the guide, give complete procedures in task pages, and describe exact behavior in the reference. Preserve
existing page URLs and heading anchors when reorganizing content.

Before submitting a docs change, run `npm run docs:build` and inspect the affected pages in both light and dark modes,
at narrow and wide widths. Run the docs tests as part of `npm test` or `npm run coverage`. Source excerpts must say
when closing lines are omitted; JSON excerpts must not look like complete inventories.

A pull request that changes `src/` or `schema/` changes the docs too, or says why not: the "Docs required" check
fails until a file in `docs/` or `README.md` changes, the "No docs change is needed" box in the pull request template
is ticked, or a maintainer adds the `no docs` label. A release pull request, which only changes `CHANGELOG.md`,
`package.json`, `package-lock.json` and `.changeset/`, passes on its own.

`tests/docs.test.ts` keeps the docs true to the code. An HTML comment above a code block says where it comes from:

- `<!-- code: trading-web/tests/alerts.spec.ts -->`: the block is in that fixture file. A `// ...` line stands for
  lines left out.
- `<!-- output: trading-web -->`: every key in the JSON block has the same value in that fixture's golden output.
  Every JSON block needs one.
- `<!-- output: quote-gateway --expand-cases -->`: the JSON is checked against a fresh scan with case expansion.
- `<!-- scan: trading-web -->`: the command scans that fixture with the patterns in `tests/examples.ts`.
- `<!-- recipe: trading-web -->`: above a Node.js recipe, which runs on that fixture's golden output and must print
  the next block.
- `<!-- types: ScanOptions, Framework -->`: no block is written. The docs build puts those declarations there, with
  their comments, as they are in `src/`, so the docs never show a type that differs from the code.

It also checks that the reference pages list every diagnostic, command line option and output key, and that every
runner has its section in the syntax reference, its column in the comparison with the runners, its name on the pages
that say what the scan reads, and its oldest supported version where the versions are given.

The checks can't read prose. A change belongs on every page that describes the behaviour it changes, not only one:
search the docs for the old behaviour, such as a list of runners, a version, a default or a rule, and update each
place. The docs describe the code on `main`, whatever version introduced a rule.

## Changesets

Every change that affects users carries a changeset. Run `npx changeset` and describe the change in a sentence.

Before 1.0:

- A breaking change, including one to the output format, is `minor`. Never choose `major`: it would release 1.0.0.
- A new feature is `minor`.
- A fix is `patch`.

When the output changes, follow the versioning rules on the [output
page](https://huldoser.github.io/test-inventory/reference/output#versioning).

## Releases

Releases are made from `main`. Changesets collect there until a maintainer releases them; nothing is published until a
release pull request is merged.

1. Read each pending changeset in `.changeset/` and check that the docs describe it, on every page it touches, as
   the Docs section above says. Fix what's missing in a pull request first.
2. On an up-to-date `main` with no local changes, run `npm run release`. It checks that `main` matches GitHub, that
   changesets are waiting and, when gh is installed, that the latest `Scan public projects` job on `main` passed, as that
   job blocks no merge. It then makes a `release-x.y.z` branch, runs `changeset version`, updates the lockfile, commits
   "Release x.y.z", pushes the branch and opens the pull request, with gh when it is installed and otherwise through a
   link it prints. `changeset version` reads a GitHub token to link each change to its pull request: `GITHUB_TOKEN`
   when it is set, otherwise the one gh is logged in with. `npm run release -- --dry-run` shows the steps first.
3. Review the new `CHANGELOG.md` entry and the version in the pull request, and squash merge it when the checks pass.
4. The push to `main` starts the Release workflow. It builds, tests and packs the package, publishes it to npm with
   provenance, pushes the `vx.y.z` tag, creates the GitHub release and deploys the docs. Merging is the approval: only
   `main` may use the `npm` environment, and the ruleset on `main` requires a pull request with passing checks.
5. npm lists the new version a few minutes after the run publishes it. Check with
   `npm view test-inventory@x.y.z --prefer-online`. Until then it finds nothing; don't re-run the publish job, as npm
   already has the version.

The same steps by hand, if the script can't be used:

1. Branch from an up-to-date `main`, for example `release-0.2.0`.
2. Run `GITHUB_TOKEN=$(gh auth token) npx changeset version`. It raises the version in `package.json`, writes
   `CHANGELOG.md` and deletes the changesets it used. The token is set for this one command and stored nowhere.
3. Run `npm install --package-lock-only` so that `package-lock.json` has the new version too.
4. Commit as "Release x.y.z", push, and open a pull request, then continue from step 3 above.

npm publishes with trusted publishing: the package's trusted publisher on npmjs.com names this repository, `release.yml`
and the `npm` environment, and allows `npm publish`. It must exist before a release pull request is merged, or the
publish fails with `E404 Not Found`; no npm token is involved. A maintainer with two-factor authentication sets it up
on the package's settings page on npmjs.com, or in a terminal:

```sh
npm trust github test-inventory --file release.yml --repo Huldoser/test-inventory --env npm --allow-publish
```

The workflow creates the tags. To create one by hand, use `npx changeset git-tag`, never `changeset tag`, which is a
deprecated name for it.

### Docs between releases

The site normally changes with a release. To ship a docs fix sooner, run the Docs workflow from the Actions tab. With
`ref` empty it builds the docs of the latest release tag; with `ref` set to `main` it builds `main`, which is right
only when `main` has no unreleased changes that the docs describe.

### When a release goes wrong

- **The version is on npm, but there is no tag or GitHub release**, for example when the workflow failed after
  publishing. Running it again doesn't help: it sees that the version is published and does nothing. On the release
  commit, run `npx changeset git-tag`, push the tag with `git push origin vx.y.z`, and create the GitHub release for
  that tag with the `CHANGELOG.md` entry as its notes.
- **A release is broken.** Deprecate it first, so that new installs warn, with a message that says what is wrong and
  which version to use: `npm deprecate test-inventory@x.y.z "<message>"`. Then release the fix as a patch.
- **Unpublishing** is only for the first 72 hours after a publish, and a version number can never be used again, even
  after it is unpublished. Prefer deprecating.

## Dependencies

Dependencies stay on their newest versions; nothing updates them automatically, and `npm outdated` lists the ones
with a newer version. Update them in a pull request, after reading their changelogs. CI installs the versions in the
lockfile with `npm ci`, but npm never publishes the lockfile: users install the runtime dependencies from the ranges
in `package.json`.

The range of a dependency decides what `npm update` may install, and `tests/dependencies.test.ts` checks it:

- An exact version for a package whose version shows in files that CI compares: `oxc-parser` decides the scan output,
  the goldens record the version of `vitest`, `ts-json-schema-generator` writes `schema/v1.json`, and `prettier`
  formats every file. The `@vitest/` packages have the version of `vitest`. A prerelease, such as VitePress
  2.0.0-alpha.21, is exact too, since `^` would also accept the next alphas.
- `~` for a package whose minor releases can change results: `typescript` doesn't follow semantic versioning, and the
  minor releases of `eslint` and `typescript-eslint` can report more errors. `@types/node` has the version of the
  oldest supported Node.js in `engines`, so that newer APIs are not used by accident.
- `^` for every other package, so that users get the fixes of the runtime dependencies and share one copy with their
  other tools. On a 0.x version, such as `tinyglobby` `^0.2.17`, `^` only accepts patch releases.
- A peer dependency, if one is added, takes the widest range that works.

`typescript` stays on 6.0: typescript-eslint, TypeDoc and ts-json-schema-generator use the TypeScript 6 API, which
TypeScript 7 does not have.

ts-json-schema-generator 2.10.0 uses `globSync` to find the schema entry file. Its override selects glob 15 because
glob 14 has no fix for [GHSA-w4g8-mp59-hhc3](https://github.com/advisories/GHSA-w4g8-mp59-hhc3).
The generator's 3.0 release drops glob and requires TypeScript 7.1. When upgrading the generator, remove the
override and check all five schemas with `tests/schema.test.ts`.

TypeDoc 0.28.20 depends on minimatch 10, which is affected by
[GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249). Its override selects minimatch 11, the
version the scan depends on to match Mocha's globs.
`npm run docs:api` starts TypeDoc in `scripts/typedoc`, where the private manifest names the package and points
directly to its TypeScript entry. This keeps the JSON schemas out of the API reference and avoids TypeDoc's glob
expansion. When TypeDoc supports minimatch 11, remove the override and recheck the generated pages.

## Pull requests

Keep a pull request to one change. Its title becomes the commit message when it is merged, so write it as a sentence
that says what the change does.
