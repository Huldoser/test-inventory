---
'test-inventory': patch
---

Bun's `concurrentTestGlob` now marks tests as parallel in a project whose path has a folder that starts with a dot, such
as `~/.worktrees/app`. Bun matches the glob against the file's whole path, and its wildcards match such folders; the
scan didn't match them, so the tests of those files had `isParallel: false`.
