---
'test-inventory': minor
---

- Add `diffGit()` library API and `test-inventory diff --git <baseRef> [headRef]` CLI mode to compare git revisions directly against the working tree or another ref without modifying the repository.
- Add SARIF 2.1.0 output (`--format sarif` on scan and diff, plus `formatSarif()` and `formatDiffSarif()` library exports) for GitHub Code Scanning and IDE SARIF viewers.
- Add `--assertion-helper <name>` CLI option and `assertionHelpers` scan option (supporting bare identifiers, exact member chains, and `*.method` wildcards) so custom assertion helpers count toward `assertionCount` and `hasAssertionCall`.
