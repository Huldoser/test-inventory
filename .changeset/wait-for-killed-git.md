---
'test-inventory': patch
---

Wait for the `git` process to exit after stopping it when materializing a revision fails, so its working directory is no longer held open on Windows.
