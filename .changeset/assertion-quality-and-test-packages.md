---
'test-inventory': minor
---

Each test record now reports `assertionCount`, `weakAssertionCount` and `vacuousAssertionCount` across `expect()`,
`node:assert`, Chai `assert.*` and Cypress `.should()` / `.and()` calls, and `diffInventories()` reports
`assertionsWeakened` when a test loses all assertions, gains a vacuous assertion such as `expect(true).toBe(true)` or
`expect(x).toBe(x)`, or replaces specific assertions with weak checks such as `toBeDefined()` or `assert.ok(x)`.
Scans also accept `--test-package <name>` (`testPackages` in `scan()` and `scanSource()`) to read exports of wrapper
packages such as `@nuxt/test-utils/playwright` or `@fast-check/jest` as the scanned framework's test and assertion
functions.
