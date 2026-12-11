---
"@appport/eve-world-feltdb": minor
---

Require `@feltdb/core` 0.27 and add `world.feltdb.journalStatus()`, which reports journal size and compaction health.

The peer range is now `>=0.27.0 <0.28.0`. FeltDB 0.27 refuses to open a directory whose journal lost acknowledged commits, or that holds data without a readable snapshot, instead of starting short or empty. It also writes a journal format that older releases cannot open, so back up the `EVE_FELTDB_PATH` directory before upgrading if you may need to go back.
