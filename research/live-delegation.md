---
issue: TBD
status: implemented
last_updated: "2026-12-14"
---

# Live delegation

> **AI status:** Written entirely by AI; human review pending.

A live surface, such as a realtime speech model today or a camera or wearable front end later,
needs low-latency turn-taking that a durable agent turn can't provide. The voice template solved
this with a template-local `VoiceDelegate`: the realtime model talks, and every substantive request
becomes a turn on one eve session. That logic is not voice-specific, was untested, and copied eve's
typed-answer matching. `eve/experimental/live` moves it into eve so every live surface shares one
implementation.

## Authoring API

```ts
import { LiveDelegate } from "eve/experimental/live";

const delegate = new LiveDelegate({
  session: agent, // useEveAgent(), its Vue/Svelte counterparts, or a ClientSession
  clientContext: "Your reply will be read aloud. Answer in one to three short sentences.",
  relay: (delegationId, kind, text) =>
    realtime.appendContext(delegationId, kind === "answer" ? "commentary" : "thinking", text),
});

// front end: delegation-created → delegate.delegate(id, whatThePersonSaid)
// eve: onEvent → delegate.observe(event); onFinish → delegate.settled()
// hang-up → await delegate.dispose()
```

## Semantics

```
front end ──delegate(id, words)──▶ LiveDelegate ──send / respond / cancel──▶ eve session
    ▲                                   │  ◀──────── SessionStreamEvent ────────┘
    └──── relay(id, progress|answer) ───┘
```

- **Words, plus what the front end perceived.** `delegate()` takes eve's `MessageContent`, so a
  camera or screen front end attaches a frame as a file part beside the person's words; the agent
  and its tools are unchanged. A request that carries perceived content never answers a prompt.
- **One delegation at a time.** A request waits until the previous turn settles, so each answer
  reaches the delegation that asked for it, and a send never steers a running turn.
- **`progress` is silent, `answer` is presented.** The front end decides what presenting means
  (speech, captions, a heads-up display). `clientContext` tells the agent how its reply will be
  presented; eve never persists it, so agent instructions stay surface-neutral.
- **Only the person answers prompts.** While a turn waits on a prompt, a delegation answers it
  only when the person's words, minus punctuation and filler, name one of its options under
  eve's typed-reply matching (`answerFromText`). "Don't approve" and "yes" answer nothing.
  Sign-ins and prompts without options are never answered from speech. The answer goes through
  `respond()`, so eve's responder check applies as for a click.
- **Ending the call cancels the turn.** `dispose()` drops queued requests and cancels the running
  turn; nothing is relayed afterwards.

## Boundaries

- The transport, codec, and provider stay with the surface. eve does not carry audio or video;
  AppPort streams are JSON-only by design.
- Transcript assembly (which words belong to a delegation) is surface-specific and stays with it.
- The template keeps its own copy until a published eve contains this entry; it pins `eve` from
  npm.
- Not decided: recording on `response.submitted` that an answer came from speech, and free-text
  answers by voice. Both need a server-side carrier, like the channel `answerText`, rather than
  client-side resolution.
