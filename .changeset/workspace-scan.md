---
'test-inventory': minor
---

Add multi-runner workspace scanning with `--all` on the CLI and `scanWorkspace()` / `discoverRunners()` in the library:

- Discover all supported test runners under a project root (from `package.json` manifests, scripts and runner configs including variant config names) and scan them in one command.
- Reconcile overlapping files across runners so non-owning runners drop cross-runner duplicates and `framework-mismatch` / `file-not-run` noise.
- Support `WorkspaceInventory` directly in `filterInventory()`, `pickTestFields()`, `runCommands()` (`--all --related - --format commands`), `formatSarif()` (`--all --format sarif`), and `--format jsonl`.
- Publish and export the `test-inventory/schema/workspace-v1.json` JSON Schema.
