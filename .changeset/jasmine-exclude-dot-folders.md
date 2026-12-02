---
'test-inventory': patch
---

A Jasmine `spec_files` glob that starts with `!` now leaves out files in folders that start with a dot, as Jasmine
does. A config that lists `.generated/**/*.spec.js` and `!**/*.pending.spec.js` no longer lists
`.generated/fills.pending.spec.js` as run.
