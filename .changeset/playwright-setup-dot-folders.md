---
'test-inventory': patch
---

The `dependencyHash` of a Playwright test now covers the files of its setup projects that are in a folder that starts
with a dot, such as `e2e/.auth/login.setup.ts`. Playwright runs them, but the scan didn't look in those folders.
