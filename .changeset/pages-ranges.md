---
"barcode-grader": patch
---

`--pages` accepts ranges (`--pages 1,3-5`). A part that is neither a page number nor a low-to-high range (`--pages x`, `--pages 0`, `--pages 4-2`) is now a usage error naming the bad part, instead of being silently dropped so every page was scanned.
