---
'test-inventory': patch
---

Fix scans of large repositories that ran out of memory since 0.19.0. A scan kept at most 512 imported modules and read the others again each time they were needed, but still held on to every earlier copy.
