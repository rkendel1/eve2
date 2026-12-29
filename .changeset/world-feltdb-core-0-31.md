---
"@appport/eve-world-feltdb": patch
---

`@appport/eve-world-feltdb` accepts `@feltdb/core` 0.28 through 0.31 (peer range `>=0.27.0 <0.32.0`), so applications that use it, FeltKit's included, can move to FeltDB 0.31.

The package is built and tested against 0.31.0 (its unit and scenario suites, unchanged). A directory written by 0.27 opens with 0.31, and one 0.31 has written still opens with 0.27: this package's embedded journal did not change format. FeltDB's one-way change since 0.27 is the server's state log (format 3), which this package does not use.
