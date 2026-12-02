---
'test-inventory': patch
---

Mocha `spec` globs now tell upper from lower case on macOS and Windows too, as Mocha 10 does on every system and Mocha
11 and later do on Linux, so a project lists the same files on every system. A spec of `test/[a-z]*.js` no longer
lists `test/Orders.spec.js` as run there.
