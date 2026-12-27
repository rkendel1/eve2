---
"@appport/eve-world-feltdb": patch
---

`@appport/eve-world-feltdb` accepts `@feltdb/core` 0.28 (peer range `>=0.27.0 <0.29.0`), so applications that use it, FeltKit's included, can move to FeltDB 0.28.

The package is built and tested against 0.28.0 (its unit and scenario suites, unchanged). A directory written by 0.27 opens with 0.28, and one 0.28 has written still opens with 0.27: this package's embedded journal did not change format. FeltDB 0.28's one-way change is the server's state log (format 3), which this package does not use.
