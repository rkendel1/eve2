---
"eve": minor
---

`createEveHost` from `eve/experimental/host` can now restore a conversation with its work cancelled: `restore: { connection, cancel: true }` ends the conversation's open turns as cancelled instead of continuing them.

No step runs and no agent task is started again. Open calls settle as interrupted, and the turns of the agents the conversation started end cancelled. A host uses it to cancel a conversation's work after the host that ran it was stopped, for example when an AppBoundry host interrupts a running delivery to cancel it.
