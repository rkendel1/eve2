---
"eve": minor
---

File parts can carry a structured `observation` (id, source, capture time, correlation id) that eve validates and records with the message, and `LiveDelegate.delegate()` takes what the live front end perceived as typed observations that use it.

`LiveDelegate` sends each observation after the person's words, labelled as evidence rather than instruction, sorted by capture time, and at most once per id. A delegation that carries observations never answers a prompt. A spoken answer records the words heard as its `text`, so durable history tells it apart from a click; who answered is still the authenticated caller. A delegate that was disposed ignores later delegations. Before this change, a spoken option that arrived after `dispose()` could still answer a prompt the cancelled turn had left open.
