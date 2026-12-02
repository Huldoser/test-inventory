---
'test-inventory': patch
---

Mocha `ignore` and `exclude` globs now tell upper from lower case on macOS and Windows too, as Mocha does. An ignore of
`test/*.LEGACY.js` no longer leaves out `test/fills.legacy.js` there, so its tests are listed as run, as on Linux.
