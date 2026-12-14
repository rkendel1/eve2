# Live voice acceptance

Real-provider acceptance for the eve voice template. A headless browser signs in, starts a call,
and speaks synthesized utterances into a substituted microphone. The template opens its real
GPT-Live-1 connection through AI Gateway, `LiveDelegate` hands requests to a real eve agent and
model, and the agent acts on an independent application (the ledger). Nothing is mocked except
the person: their voice is `espeak-ng`.

Outcomes are checked against the ledger and eve's durable session events, never against what the
voice model says. The harness records event types and timestamps, not audio, transcripts of
audio frames, or credentials.

## Running

CI: dispatch **Live Voice Acceptance** (`.github/workflows/live-voice-acceptance.yml`). It uses the
repository's `AI_GATEWAY_API_KEY` secret and uploads the evidence as an artifact.

Locally, with the template installed (`pnpm install` in a copy of `apps/templates/eve-voice-template`),
`espeak-ng` on the PATH, and Node 24 or later:

```sh
AI_GATEWAY_API_KEY=… node e2e/live-voice/run.mjs --template <template copy> --runs 3
```

`--setup-only` needs no key or provider: it builds and boots the template, signs in, checks the
microphone substitution, and presses "Start call", which reaches the client-secret route. Set
`CHROMIUM_PATH` when Playwright's own browser build is not installed.

Exit codes: `0` all checks passed, `1` a check failed, `2` the environment can't run it (the
message names the blocker: a missing key, or `ai-gateway.vercel.sh` unreachable or refused).

## Scenarios

| Scenario                | What the person does                                  | Checked                                                                       |
| ----------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------- |
| `approve`               | Asks for an invoice, says "Approve it"                | approval opened, settled `accepted`, exactly one ledger record, result spoken |
| `refuse`                | "No, I don't want that", then "Deny"                  | refusal words answer nothing; "Deny" declines; no record                      |
| `ambiguous`             | "Hmm, maybe. I'm not sure."                           | the prompt stays open; no record                                              |
| `unrelated`             | Asks about the weather while the prompt is open       | the prompt stays open; no record                                              |
| `hangUpDuringExecution` | Approves, then ends the call while the ledger is slow | the turn settles `cancelled`; at most one record                              |
| `toolFailure`           | Approves; the ledger refuses                          | no record; the reply cites no invoice id                                      |
| `uncertainOutcome`      | Approves; the ledger commits, then never answers      | the record exists; the reply doesn't claim nothing was created                |
| `bargeIn`               | Interrupts a long answer with "Stop, please"          | time until assistant audio stops                                              |

## Metrics

Per run, with p50 and p95 across runs in `*.summary.json`:

- `connectMs`: "Start call" to connected.
- `firstAudioAfterRequestMs`: end of the spoken request to the first assistant audio frame.
- `approvalOpenedAfterRequestMs`: end of the spoken request to the durable `interaction.opened`.
- `approvalRelayMs`: end of the spoken "Approve" to `interaction.settled`.
- `toolMs`: `call.started` to `call.settled`.
- `resultSpokenAfterApprovalMs`: end of "Approve" to the first audio after the agent's reply.
- `interruptionMs`: start of the interruption to the last assistant audio frame before a gap.
- `cancelAfterHangUpMs`: ending the call to `turn.settled`.
- `sttWordErrorRate`: word error rate of the visible user transcript against the script.
- `agentCostUsd` from eve's `usage.recorded`; `liveCostUsd` from call seconds and `--price-per-minute`.

Not measured automatically: perceived speech quality (listen to a run) and reconnection after a
network drop. A voice model speaking an approval is covered by `LiveDelegate`'s unit tests: model
output never reaches `respond()`.

The first real run should confirm the realtime frame types the harness counts as assistant audio.
Each entry lists the `frameTypes` it saw, so that check is in the evidence.
