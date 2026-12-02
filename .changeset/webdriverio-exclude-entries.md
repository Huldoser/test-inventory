---
'test-inventory': patch
---

WebdriverIO 10.2 reads each `exclude` entry on its own, and so does the scan now, for 10.2 and when the version is
unknown: an entry with a `/`, `\` or `*` is a glob, and any other leaves out the files whose URL contains it. A config
with `exclude: ['./test/specs/orders/legacy-*.e2e.js', 'smoke']` now leaves out the legacy order specs too. Before
10.2, a config that mixes the two kinds still reads every entry as text, as WebdriverIO did.
