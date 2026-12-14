---
"eve": minor
---

Add `eve/experimental/live`, whose `LiveDelegate` connects a live conversational front end, such as a realtime speech model, to one durable eve session.

The front end listens, talks, and takes turns; eve runs tools, asks for approvals, and keeps the conversation's state. `LiveDelegate` runs the front end's delegations one at a time, forwards the person's words with anything the front end perceived (such as a camera frame as a file part), relays the agent's progress as `progress` and its replies as `answer`, answers an open prompt only when the person's words name one of its options (by the same matching eve applies to typed replies), and cancels the running turn when the call ends. It moves the delegation logic of the voice template into eve so that voice, camera, and other live surfaces share one tested implementation.
