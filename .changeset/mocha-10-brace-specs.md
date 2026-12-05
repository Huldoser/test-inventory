---
'test-inventory': patch
---

A Mocha 10 `spec` with braces that expand to several patterns, such as `test/{orders,fills}.spec.js`, or a one-letter
class such as `test/[o]rders.spec.js`, is now read as a glob, as Mocha 10 reads it. The scan read it as a path, as Mocha
11 and later do, and listed none of its files as run.
