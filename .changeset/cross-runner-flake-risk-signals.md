---
'test-inventory': minor
---

Generalize `fixedWaits` sleep/wait detection across all 9 runners (`cy.wait(ms)`, `browser.pause(ms)`, `driver.pause(ms)`, `Bun.sleep(ms)`, `node:timers/promises`, `util.promisify(setTimeout)` and `new Promise((resolve) => setTimeout(resolve, ms))` sleeps, resolving constant expressions and forwarded helper arguments while excluding Cypress alias waits), add `unawaitedAssertionCount` plus SARIF findings for unawaited async assertions and fixed waits, and recognize CommonJS `require()` bindings for assertion and timer modules.
