---
'test-inventory': patch
---

WebdriverIO `exclude` entries, and a capability's `specs` and `exclude`, are now read as the project's WebdriverIO
version reads them. Before 8.29 every `exclude` entry is a glob, so `exclude: ['./test/specs/legacy/*.e2e.js', 'smoke']`
in WebdriverIO 7 leaves out the legacy specs, which the scan listed as run. A `*` makes an entry a glob from 8.43 on the
8 line and from 9.11, and an entry that names a suite is text before 9.23. A glob without a `/` matches a file's name
at any depth only from 8.14. A capability's `exclude` replaces the config's before 7.26, and applies only when the
config's leaves out nothing until 9.15. Before 8.31 a capability's `wdio:specs` and its `alwaysMatch` are not read, and
before 8.0 `rootDir` is not read.
