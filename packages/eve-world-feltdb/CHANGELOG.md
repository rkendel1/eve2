# @appport/eve-world-feltdb

## 0.3.1

### Patch Changes

- 226cbae: `@appport/eve-world-feltdb` accepts `@feltdb/core` 0.28 through 0.31 (peer range `>=0.27.0 <0.32.0`), so applications that use it, FeltKit's included, can move to FeltDB 0.31.

  The package is built and tested against 0.31.0 (its unit and scenario suites, unchanged). A directory written by 0.27 opens with 0.31, and one 0.31 has written still opens with 0.27: this package's embedded journal did not change format. FeltDB's one-way change since 0.27 is the server's state log (format 3), which this package does not use.

## 0.3.0

### Minor Changes

- 00d2fcc: Require `@feltdb/core` 0.27 and add `world.feltdb.journalStatus()`, which reports journal size and compaction health.

  The peer range is now `>=0.27.0 <0.28.0`. FeltDB 0.27 refuses to open a directory whose journal lost acknowledged commits, or that holds data without a readable snapshot, instead of starting short or empty. It also writes a journal format that older releases cannot open, so back up the `EVE_FELTDB_PATH` directory before upgrading if you may need to go back.

## 0.2.0

### Minor Changes

- cc76645: `createWorld()` now waits for a killed host's lock on its directory to clear, so a restarted host takes its sessions over instead of failing with `STATE_LOCKED`.

  `createWorld()` returns a promise. It retries FeltDB's `STATE_LOCKED` for up to `EVE_FELTDB_OWNER_WAIT_MS` (default 15 seconds), then fails; a directory held by a live or paused process is still refused. eve accepts the promise as it is; a caller that uses the World directly must await it.

### Patch Changes

- Support `@feltdb/core` 0.26: the peer range is now `>=0.25.0 <0.27.0`, and the package is built and tested against 0.26.0.
- 05363da: Depend on the same Zod version as eve, from the workspace catalog.

## 0.1.2

### Patch Changes

- `feltdbWorldMemory()` stores an agent's `fileMemory` documents in FeltDB beside the FeltDB World.

  Use `fileMemory({ backend: feltdbWorldMemory() })` in an agent that runs on `@appport/eve-world-feltdb`: it opens `<EVE_FELTDB_PATH>/memory` once per process with the World's transaction-id retention, so memory no longer needs local files.

## 0.1.1

### Patch Changes

- `feltdbWorldMemory()` stores an agent's `fileMemory` documents in FeltDB beside the FeltDB World.

  Use `fileMemory({ backend: feltdbWorldMemory() })` in an agent that runs on `@appport/eve-world-feltdb`: it opens `<EVE_FELTDB_PATH>/memory` once per process with the World's transaction-id retention, so memory no longer needs local files.

## 0.1.0

### Minor Changes

- 4a66499: New package `@appport/eve-world-feltdb` adds durable, verified payload storage for eve's FeltDB World.

  It has three backends: FeltDB records, FeltDB's content store, and a folder eve owns. The World itself is not included yet.
