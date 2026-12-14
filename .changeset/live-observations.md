---
"eve": minor
---

`LiveDelegate.delegate()` takes what the live front end perceived as typed observations (a camera frame, a screen capture, or an image the person chose), and a delegate that was disposed ignores later delegations.

Each observation reaches the agent after the person's words, labelled with its source and capture time as evidence rather than instruction, and is recorded with the message. A delegation that carries observations never answers a prompt. Before this change, a spoken option that arrived after `dispose()` could still answer a prompt the cancelled turn had left open.
