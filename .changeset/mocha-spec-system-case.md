---
'test-inventory': patch
---

Mocha `spec` entries now follow the system the scan runs on, as Mocha does. On macOS and Windows, a path such as
`test/ORDERS.spec.js`, or the part of a glob without wildcards, such as `TEST/` in `TEST/*.spec.js`, finds a file in any
case, and from Mocha 11 the wildcards do too, so `test/[a-z]*.js` also lists `test/Orders.spec.js` as run there. On
Linux, nothing changes.
