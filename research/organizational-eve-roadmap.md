---
issue: "none: organizational Eve as a production AppBoundry .app (working roadmap; no tracking issue yet)"
status: in-progress
last_updated: "2026-11-27"
---

# Organizational Eve as a production AppBoundry .app: roadmap

**Destination.** One organization-owned Eve:

- It runs as a genuine AppBoundry application (`appboundry.app/1`: Wasm module plus manifest).
- Every FeltKit application of that organization connects to it through `connect({ application, conversation })`.
- Applications supply context and explicitly authorized capabilities.
- People supply identity and authority on each delivery.
- Sessions survive host restarts.
- Nothing runs per application while Eve is idle.

**Storage principle.** AppBoundry uses FeltDB as its default durable state layer. It is not an integration an
application selects.

- Platform-owned state lives in host-reserved FeltDB collections that application-facing data operations cannot
  reach. That covers agent sessions and event streams, lifecycle and deployment metadata, platform-managed
  configuration, durable execution and recovery records, and the state of future capabilities.
- Each capability defines its own reserved namespace, access boundary, transaction semantics and lifecycle. It
  may expose narrowly scoped access to that state; sharing a database never grants an application access to it.
- Applications reach their own data only through their application-facing interfaces.
- Platform state lives wherever the organization's AppBoundry FeltDB lives. AppBoundry adds no second database
  or external persistence service for agent state.
- Eve stays storage-independent through `EveHostStore`. It takes no direct FeltDB dependency: AppBoundry's
  FeltDB-backed `sessions@1` is the default production store, and other hosts may supply others.

This document is the working plan:

- Update the **status table** (§5) as slices land.
- Do not rewrite the inventory without new evidence.

Evidence was gathered on 2026-11-26 from these commits:

| Repository             | Branch                           | Commit    | Note                                                         |
| ---------------------- | -------------------------------- | --------- | ------------------------------------------------------------ |
| `rkendel1/eve2`        | `main`                           | `07106ae` | the slice described in §1.1 is in the PR that adds this file |
| `rkendel1/appboundry`  | `claude/trusting-faraday-j5o0md` | `ac98b3f` | plus this PR's `experiments/eve-host-boa` changes            |
| `rkendel1/feltkit`     | `claude/trusting-faraday-j5o0md` | `945ffdb` |                                                              |
| `rkendel1/meetings`    | `claude/trusting-faraday-j5o0md` | `bc63791` |                                                              |
| `rkendel1/feltkit-eve` |                                  | `7a21e97` |                                                              |

Statuses used below:

- **Verified:** implemented, with passing tests on the target path.
- **Off-path:** implemented, but not verified on the target execution path.
- **Partial:** partially implemented.
- **Proposed:** a document or interface only.
- **Missing.**
- **Blocked:** waiting on another repository.

## 1. Current-state inventory

### 1.1 eve2: runtime

| Capability                                                                                                                                    | Status                                                      | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host-independent interface: `createEveHost`, `connect({ application, conversation })`, host-supplied models, fetch, timers and `AsyncContext` | Verified                                                    | `packages/eve/src/public/experimental/host/index.ts`; `host.integration.test.ts`; Boa: `appboundry` `experiments/eve-host-boa/test/boa.test.mjs` (12/12)                                                                                                                                                                                                                                                                           |
| Neutral platform boundary for the guest                                                                                                       | Verified                                                    | `pnpm --filter eve check:host-neutral`                                                                                                                                                                                                                                                                                                                                                                                             |
| **Durable host sessions:** `createEveHost({ store })` (`EveHostStore`) and `EveHost.restoration`                                              | Verified (Node and Boa, separate OS processes with SIGKILL) | Implementation: `execution/in-process/session-store.ts`, `in-process/runtime.ts` (`restore`, `restoreEntry`), `in-process/host.ts`, and the `SessionCheckpointSink` hook in `execution/session/turn.ts`, called from `program.ts` and `turn.ts`. Tests: `public/experimental/host/host-restore.integration.test.ts` (one process, fenced store); `appboundry` `experiments/eve-host-boa/test/restart.test.mjs` (Node 3/3, Boa 3/3) |
| Restore covers                                                                                                                                | Verified                                                    | turn start, each continuing step, approval wait, idle wait. Completed effects are adopted, uncertain effects are reported and not re-run, unreadable checkpoints are refused and left intact.                                                                                                                                                                                                                                      |
| Restore does not cover                                                                                                                        | Missing                                                     | subagent child sessions, workflow-tool runs, timers, and deliveries accepted mid-turn but not yet consumed (`research/resumable-session-program.md`)                                                                                                                                                                                                                                                                               |
| Durable recovery on Node Workflow + FeltDB                                                                                                    | Off-path for `.app`                                         | rkendel1/eve2#36 and rkendel1/eve2#38; `test/scenarios/feltdb-restart-recovery.scenario.test.ts`. This is **not** evidence for the Wasm path.                                                                                                                                                                                                                                                                                      |
| A call's start is durable before the call runs                                                                                                | Verified on Workflow                                        | rkendel1/eve2#38. On the host interface, every store append is durable before it resolves (the `EveHostStore` contract).                                                                                                                                                                                                                                                                                                           |
| Session access by owner, plus `sessionAccess`                                                                                                 | Off-path                                                    | rkendel1/eve2#37. It is enforced on `eve/channels/eve` HTTP routes; the host interface has no HTTP routes. The owner key is restored with each host session.                                                                                                                                                                                                                                                                       |
| `eve/advance` (effects as data)                                                                                                               | Proposed                                                    | `research/resumable-session-program.md` §API. Not needed for the destination so far.                                                                                                                                                                                                                                                                                                                                               |

### 1.2 AppBoundry: platform

| Capability                                                                                                                                        | Status                         | Evidence                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `appboundry.app/1` manifest, validator, loader, CLI (`run`, `verify`, `inspect`, `contract`)                                                      | Verified                       | `packages/appboundry-host/src/manifest.ts` (`ArtifactManifest`, `parseManifest`), `artifact.ts` (`loadArtifact`), `cli.ts`; `docs/artifact-formats.md`; tests `appboundry-host/test/artifact-host.test.ts`, `packages/appboundry/test/artifact-formats.test.ts` |
| Production guest execution (FeltKit Boa engine in Wasm, worker per instance, `abg_invoke`/`abg_resume`, limits)                                   | Verified                       | `appboundry-host/src/guest.ts`, `host.ts` `#operate`                                                                                                                                                                                                            |
| Host operations offered: `db.*`, `outbox.stage`, `events.stage`, `tenancy.read`, `crypto.token`, `service`, `capability.list`/`capability.invoke` | Verified                       | `host.ts` (around lines 954-1013), `SUPPORTED_INTERFACES` in `manifest.ts`                                                                                                                                                                                      |
| `model.stream`, `net.fetch`, `timer.sleep` for a guest                                                                                            | Missing in the production host | They exist only in `experiments/eve-guest-spike/host/ops.mjs` and `experiments/eve-host-boa/host/*`. `net.fetch` is refused on purpose (`isolation-verify.ts`).                                                                                                 |
| Durable store for the Eve guest's sessions                                                                                                        | Missing in the production host | It exists only as the experiment's `store.*` operations (`experiments/eve-host-boa/host/file-store.mjs`). Guests have `db.*` on declared collections, writable only from mutations.                                                                             |
| Host capabilities for agent execution (`runs@1`, `model@1`, `workspace@1`, `checks@1`)                                                            | Proposed                       | `docs/architecture/agent-execution-host-capabilities.md`                                                                                                                                                                                                        |
| Long-running or suspendable invocation; idle release or resume of a guest                                                                         | Missing                        | instances are reused only while warm; actions are capped (15 min)                                                                                                                                                                                               |
| Eve packaged as a `.app`                                                                                                                          | Missing                        | the experiments run under a test harness: no manifest, no producer                                                                                                                                                                                              |
| Guest cold start                                                                                                                                  | Partial                        | about 39 s to load and 567 MB of linear memory, against a 256 MiB default limit (`experiments/eve-host-boa/README.md`)                                                                                                                                          |
| Application principal per deployed app; two-party grants; revocation                                                                              | Verified                       | `docs/contracts/application-participation/01-application-principal.md`, `02-requirements-and-grants.md`; `apps/cloud-portal/test/application-principal.test.ts`, `participation.test.ts`                                                                        |
| Run-time `actingAs` identity for a guest's outbound calls                                                                                         | Partial                        | contract 02, "Not yet done"                                                                                                                                                                                                                                     |
| Deploy contract (upload, idempotent deployments, lifecycle, rollback)                                                                             | Off-path (local tests only)    | `docs/contracts/feltkit-deploy/CONTRACT.md`; `apps/cloud-portal/test/hosting-api.test.ts`; `packages/appboundry-agent`                                                                                                                                          |
| Secrets inside an artifact; managed capability bindings in a deployment                                                                           | Missing                        | contract §8; no provisioning code in `appboundry-agent` or `cloud-portal`                                                                                                                                                                                       |

### 1.3 FeltKit and the applications

| Capability                                                                                                               | Status                                                              | Evidence                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Per-application eve agents (`EveHost` spawns `eve start` per agent)                                                      | Verified, but **not the destination**                               | `packages/sdk/src/server/eve.ts`; `tests/e2e/agent-control-runtime.test.mjs`                                                                                                                                                                   |
| Remote executor (`EveRemoteExecutor { url, serviceKey }`, ES256 identity, `/_feltkit/eve/<agent>/key`, bridge `/invoke`) | Off-path (a scripted executor; one app and one agent)               | `packages/sdk/src/app.ts:248`, `eve.ts` `#connect`; `packages/sdk/test/eve-remote.test.ts`                                                                                                                                                     |
| Capability bridge with grant check on every call (`WorkersStore.check`: revoked or expired)                              | Verified for one app                                                | `eve.ts` `#bridge`, `runtime/workers.ts:308`; `workers.test.ts`                                                                                                                                                                                |
| "Issuer still holds what the grant covers", checked on each `/invoke`                                                    | Partial                                                             | checked only in `startDelegated`/`sendDelegated`                                                                                                                                                                                               |
| `feltkitSessionAccess()` and the signed `session` claim                                                                  | Off-path; no tests; needs an eve release with `SessionAccessPolicy` | `945ffdb`                                                                                                                                                                                                                                      |
| Multi-application connection to one Eve (per-app issuer keys or JWKS, per-app bridge routing)                            | Missing                                                             | `feltkitAuth()` accepts one issuer, one audience and one key                                                                                                                                                                                   |
| FeltKit app on the AppBoundry target using an agent                                                                      | Blocked (refused at build)                                          | `docs/APPBOUNDRY.md`, `ctx.agent`/`app.agent` rows                                                                                                                                                                                             |
| Organization concept spanning applications; app registry or discovery                                                    | Missing                                                             | tenancy is per app (`runtime/tenancy.ts`)                                                                                                                                                                                                      |
| Meetings ↔ Eve                                                                                                           | Partial                                                             | `meetings/feltkit/orgagents.ts` calls the `feltkit-eve` app through bespoke AppPort capabilities (`eve.meetings.join/notify/leave`); `tests/eve-participant.test.ts`. `feltkit-eve/app.ts` names "the AppBoundry .app" as the future executor. |

## 2. Dependency map

```
eve2   host interface ──► durable host store (this PR) ──► packaging producer (S6)
                                   │                               │
AppBoundry  sessions@1 (S2) ──► agent lifecycle + timers (S4) ──► Eve .app runs (S7) ──► deploy/ops (S10)
            model@1 (S3) ────────────┘                               │
            application connections + actingAs (S8) ─────────────────┤
FeltKit     organizational connection client (S9) ───────────────────┘
apps        Meetings + a second app on the organizational Eve (S11, final scenario)
```

Topic by topic:

1. **Organizational identity.** An AppBoundry application principal, owned by the organization. Verified as a platform capability; it is not yet applied to Eve (S7).
2. **`.app` packaging and manifest.** The format is verified. Eve is not packaged (S6), and the manifest cannot yet declare the interfaces Eve needs (S2-S4).
3. **Wasm guest execution.** The production host is verified. The interfaces Eve needs are missing (S2-S4), and cold start is over the memory limit (S5).
4. **Host interface.** Verified.
5. **Checkpoints and stream restore.** Verified in eve (#39). Production host storage is verified as `sessions@1` (S2): Eve's restart scenarios pass on it, on Node and Boa, with the store in a real `ArtifactHost`. Production model access is `model@1` (S3, in review). Eve itself does not yet run in the production host (S4, S7).
6. **Conversation identity and isolation.** Verified in eve, by application channel and conversation token. It must be preserved end to end in the connection contract (S8, S9).
7. **Per-delivery authentication and authorization.**
   - eve carries `auth` on each delivery.
   - The authority to check it belongs to the connecting application and AppBoundry grants (S8, S9).
   - `sessionAccess` applies to eve's HTTP channel and has no counterpart on the host interface. That gap is decision D4.
8. **FeltKit organizational integration.** Per-app today. The organizational client is missing (S9).
9. **Context-provider contract.** No per-delivery context is pushed today (delivery message, attachments, capability tools). It is defined in S9 on the existing delivery fields; no new provider system.
10. **Capabilities and delegated authority.** The FeltKit bridge and AppBoundry grants are verified separately. Their composition is S8.
11. **On-demand execution and idle release.** Restore makes it possible (this PR). The host lifecycle is S4.
12. **Deployment, upgrades, configuration, operations.** Partial (S10).
13. **Real application experience.** Meetings is partial (S11).

## 3. Unresolved decisions

These need an owner's decision; each blocks the slice named.

- **D1 (blocks S4): the agent guest execution model in `appboundry-host`.** Decided in S4.
  - Taken: on demand. A delivery runs in its session's lane (one delivery at a time per session, on an instance serving that session only), the instance stays warm for a bounded, configurable window (default 60 s), then is released; the next delivery starts a new instance and the guest restores the session. One organizational Eve; different sessions run in parallel within the host's limits.
  - Not taken: a resident instance per organization, and one serialized lane per application.
- **D2 (blocks S2): where Eve's store lives.** Decided in S2.
  - Taken: a host-owned, guest-private store behind a new `sessions@1` interface. Its operations are the `EveHostStore` strings.
  - The alternative is collections declared in the manifest through `db.*`. That is writable only from mutations and exposes session internals to app code, so it is not recommended.
- **D3 (blocks S3): model access.** Decided in S3.
  - Taken: one provider-neutral generation contract (FeltKit's `ctx.model.generate` request and result) and one implementation of the provider protocols (AppPort Services `streamGeneration`), run by whoever owns the model: FeltKit for a standalone application, the AppBoundry host (`model@1`) for a guest. The guest never sees a key.
  - Deferred: Resolver-held credentials for `model@1` (the binding reads the key from an environment variable today).
- **D4 (blocks S8, S9): the connection contract for applications.** Decided in S8.
  - Taken: AppBoundry `connections@1`, operator-managed durable connection records on the organizational Eve's host. A record names the application, the host principal it calls as, the capabilities it contributes and the public keys that sign its person assertions; it is `active`, `disconnected` or `revoked` (final). The application is derived from the caller, never an argument; the lane must be the application's; the person comes from a per-delivery ES256 assertion the host verifies (issuer, audience, lifetime, single-use `jti`) and removes before the guest runs.
  - Taken: acting authority is decided by AuthBoundry at the host, per capability call (`authorize/check`, `on_behalf_of` the verified person, with the agent's own credential). Delegation scope, expiry and revocation stay AuthBoundry's; nothing is cached. A connection grants no authority.
  - Not taken: bespoke capabilities per app; trusting a person named in arguments; prompt-level separation.
  - Open: session access by the calling application's own records (`feltkitSessionAccess()`) is not on this path; S9.
- **D5 (later; does not block the first production version): restoring subagent child sessions, workflow-tool runs and timers.**
- **D6 (blocks S5): cold-start strategy.** Decided in S5.
  - Taken: bundle reduction in the guest build. Code eve loads only on demand (`import()`) was 65% of the bundle and parsed at every cold start; it is now a stub that throws, naming the module, unless the guest uses it (a measured keep list).
  - Not taken: a post-load engine snapshot (load is within budget after the reduction; a snapshot does not reduce memory and needs invalidation and per-instance reseeding) and a raised memory limit (not needed).
  - Revisited 2026-12-02, experiment only: snapshot starts in AppBoundry's guest pool (appboundry `docs/experiments/guest-snapshot.md`, branch `claude/guest-snapshot`, not merged). A start falls from about 9 s to about 0.15 s, and bursts of 25 and 40 conversations that fail cold succeed. Memory is still not reduced (about 220 MiB per instance, plus a 215 MiB baseline per artifact). Invalidation is by artifact identity; the host already reseeds on every call. The guest prelude now takes its `performance` origin on first use.

## 4. Ordered implementation slices

Each slice is one PR in its owning repository unless stated otherwise. "Blocks" means the slice blocks the final `.app` goal.

**S1: Durable host sessions.** eve2. **Done in this PR.**

- Adds `EveHostStore` and restore.
- Tests: the restore integration suite, and Node and Boa SIGKILL tests.

**S2: `sessions@1`, a durable store for agent guests.** AppBoundry. Blocks.

- **Code areas:**
  - `packages/appboundry-host/src/manifest.ts`: add `sessions: [1]` to `SUPPORTED_INTERFACES`;
  - `host.ts` `#operate`: `sessions.appendLine`, `sessions.readLines`, `sessions.saveSession`, `sessions.readSessions`;
  - a host-owned FeltDB collection pair, not visible to `db.*`;
  - `docs/artifact-formats.md`.
- **Builds on:** the `EveHostStore` contract (S1) and the host's FeltDB.
- **Prerequisite:** decision D2.
- **Contract:** a new manifest interface, `sessions@1`.
- **Acceptance:**
  - a durable append resolves only after commit;
  - the line index must be the next one;
  - records are opaque strings;
  - per-application isolation of store contents;
  - the operations are refused unless declared.
- **Tests:** `appboundry-host/test/sessions-interface.test.ts`, using a probe guest. Restart persistence is checked by reopening the store in a new host process.
- **S2 status (AppBoundry PR in review; eve fix merged in #41).**
- **Implemented and verified:**
  - `sessions@1` in `appboundry-host` (`src/sessions.ts`), actions only, in the host's own FeltDB state: `_appboundry_agent_sessions` and `_appboundry_agent_session_lines`. Documented in `docs/artifact-runtime.md`.
  - Contract and failure tests (`test/sessions.test.ts`):
    - ordering;
    - `CONFLICT` for a repeated, out-of-order or concurrent append;
    - invalid input;
    - corrupt data as `DATA_LOSS`, never an empty restore;
    - uncommitted writes as `UNAVAILABLE`;
    - refusal when not declared or outside an action.
  - Isolation: two applications on one FeltDB, guest-supplied scope ignored, and `db.*` refused on both collections.
  - Process death (`test/sessions-restart.test.ts`): a SIGKILLed host, then a fresh host process reads every acknowledged line and record back in order, including after a kill mid-stream.
  - eve through `EveHostStore` (`experiments/eve-host-boa`): 12/12 SIGKILL scenarios on Node and Boa, each on the file store and on `sessions@1` in a real `ArtifactHost`:
    - history and conversation isolation;
    - approvals run once;
    - completed effects not repeated;
    - interrupted effects reported as uncertain and not retried.
  - eve's `idle()` and `dispose()` wait for store writes (#41). eve takes no FeltDB dependency.
- **Implemented, not verified against a remote FeltDB:**
  - the managed contract declares both collections, so the managed authority accepts them and managed backups include them (contract test only);
  - running `sessions@1` against a `feltdb-server` (`managed-acceptance.test.ts` with `FELTDB_REPO`) is a required test before S7.
- **Remaining limitations:**
  - durability beyond process death (for example power loss) is whatever the configured FeltDB promises;
  - the 10,000-session cap is enforced when sessions are read back with `sessions.readSessions`, not when they are written;
  - no session deletion or retention.
- **Later slices:**
  - eve does not yet run in the production host (S3 model access, S4 lifecycle and timers, S7);
  - backup, retention and operations of session state (S10).

**S3: model access across standalone FeltKit and AppBoundry.** feltkit, appport-services, appboundry. Done (in review).

One contract, three ownership paths; none requires the others:

| Pattern                | Configuration owner                                                                                                                        | Model execution                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| Standalone FeltKit app | the application's deployment (`feltkit model set`, Studio → Models, or a Resolver reference)                                               | FeltKit's runtime (`ctx.model.generate` in an action) |
| AppBoundry app         | the AppBoundry deployment (`--model <model.json>`: provider, model, endpoint, credential by environment variable, allowed inference hosts) | the host (`model@1`)                                  |
| Organizational Eve     | the organization's deployment (the same host binding, through `EveHostModels.resolve`)                                                     | the host that runs Eve                                |

- **Implemented and verified** (all four PRs merged; tests run locally against the unpublished 0.23.0 build, since CI cannot install it yet):
  - `streamGeneration` in `@appport/services` 0.23.0 (appport-services #56, merged; its CI passed): OpenAI, OpenAI-compatible and Anthropic streaming, tool calls as data, cancellation, timeout, credential scrubbing, non-200 answers (`tests/generation.test.ts`, 8 cases; package suite 468/468).
  - Standalone FeltKit (feltkit #175, merged): generation runs on the shared module; the full SDK suite passes (1008 tests: 1003 passed and 2 failed, both fixed and rerun, 2 skipped, among them the real-provider test without a key). The same action source runs standalone with the application's own model and in an artifact with the host's (`test/model-appboundry.test.ts`, 6 cases). The client-bundle scan refuses model API keys. `taskId` is optional, so code without `ctx.agent` is portable.
  - AppBoundry `model@1` (appboundry #112 and #113, merged): action-only; the host binds provider, model, endpoint, credential and `allowedHosts`; every request is checked against `allowedHosts` and never follows a redirect; the guest cannot override the binding; each call is recorded in `_appboundry_model_calls` (no content or credential; unreachable by `db.*`; in the managed contract); the binding's `timeoutMs` aborts the provider request (`test/model.test.ts`, 13 cases). A FeltKit-built artifact runs its `ctx.model` action through it (`test/feltkit-model.test.ts`).
  - eve through `model@1` (`experiments/eve-host-boa/test/model.test.mjs`, 6 cases): real eve turns on Node and in Boa; eve's `models.resolve` returns a model whose calls are `model.generate`; ordinary generation, a tool-call round trip and a provider failure. eve core unchanged; no FeltDB or provider dependency in eve.
  - S2 session durability after these changes: the 12-case restart matrix (Node and Boa, file store and `sessions@1`) passes 12/12 on the final build.
- **Blocked on release:** `@appport/services` 0.23.0 is not published. Until it is, FeltKit's `npm ci` and AppBoundry's `pnpm install --frozen-lockfile` fail (AppBoundry main since #112). Publishing it, then updating both lockfiles, is the next step.
- **Not verified:** any real provider (no credentials in CI); a remote FeltDB for the call records; Resolver-held credentials for `model@1`; customer-hosted inference beyond an OpenAI-compatible URL on loopback.
- **Limitations (not claimed):**
  - no data-classification check before model context is assembled: neither FeltKit nor AppBoundry nor eve has a classification mechanism, so what an action or Eve sends to the model is the application's choice;
  - `allowedHosts` is a destination allowlist chosen by the deployment, not a residency or sovereignty guarantee about the provider's own processing;
  - in an artifact, `ctx.model.generate` returns the whole result (the guest ABI answers once): no deltas; the action's budget does not cancel an in-flight provider request (the binding's `timeoutMs` does);
  - model calls are recorded in their own collection, not the capability outbound ledger (its records are keyed by capability and idempotency key);
  - one model per AppBoundry host; per-application or per-connection model policy for Organizational Eve is S8/S9.

**S4: agent guest lifecycle, timers and capability fetch.** AppBoundry. Blocks.

- **Code areas:**
  - `guest.ts` and `host.ts`: an `agent` invocation kind with delivery, idle detection and release, and restore on the next delivery;
  - `timer.sleep`;
  - routing of the capability endpoint to `capability.invoke` (the experiment's `capability-fetch.mjs` pattern).
- **Prerequisites:** S2, S3, decision D1.
- **Acceptance:**
  - an idle instance is released;
  - the next delivery restores the session from `sessions@1`;
  - a SIGKILLed host restores on restart;
  - approval waits survive release.
- **Tests:** a port of `experiments/eve-host-boa/test/restart.test.mjs` onto `appboundry-host`.
- **Done** (appboundry #114, merged as `d3bd22a`):
  - production host (`agents@1`, a deterministic agent fixture, not Eve): release and restore, an approval across a release, serialized deliveries to one session, parallel sessions, eviction when full, `timer.sleep` bounds, `capability.invoke` through the authorization path and refusal of an undeclared capability, `model@1` through the lifecycle (`test/agents.test.ts`, 9 cases); SIGKILL restarts for a pending approval, an in-flight capability call (reported uncertain, not repeated) and a pending timer (lost, as documented) (`test/agents-restart.test.ts`, 3 cases);
  - real Eve in the experiment harness, against the production capabilities: capability calls through `capability.invoke` keyed by `${session}:${callId}`, with an unknown outcome reported as uncertain (`experiments/eve-host-boa/test/capability.test.mjs`, Node and Boa, 4/4 after a harness fix in S5); the 12-case restart matrix 12/12;
  - fixture measurements only (not Eve): instance start 16-26 ms, cold delivery 23-41 ms, warm 2-3 ms.
- **Explicit S7 dependency:** eve's `restore()` restores every stored session. With one instance per session, eve must restore only the session being delivered before Eve runs in the production host.

**S5: cold start within limits.** AppBoundry, with eve where the bundle is reduced. Blocks production.

- **Prerequisite:** decision D6.
- **Acceptance:** a cold start under a stated budget, and memory within an agent-guest limit, both measured.
- **Budgets:** cold load under 15 s on the reference machine (the host allows 30 s, `maxInitMs`), linear memory within the host's default 256 MiB (`maxMemoryBytes`), unchanged.
- **Done in the experiment harness** (real Eve guest, FeltKit's Boa engine bounded by the host's own `boundModule`; Node v26.13.1, 4 vCPU Xeon @ 2.10 GHz):
  - bundle 12.78 MB to 4.85 MB; cold load 43-45 s to 7.8-8.6 s; memory 541 MB (traps under the 256 MiB bound) to 209 MB; restore and deliveries unchanged (restore 10 / 112 / 386 ms for 0 / 80 / 400 stored lines);
  - the whole eve-host-boa suite passes on the reduced guest (37/37: Boa and Node turns, `model@1`, `capability.invoke`, the restart matrix, `test/cold-start.test.mjs`).
- **Not yet verified:** the guest inside the production host's worker (maxInitMs, maxStepMs) as an artifact: that is S6 and S7. The keep list is this agent's; an agent that declares eve's bash, file or web tools needs them kept, which the producer should derive from the compiled agent (S6, done: the producer derives it).

**S6: Eve `.app` producer.** eve2, `packages/eve-appboundry` (`eve-appboundry build`). Done.

- **What it does.** It compiles the agent with eve's compiler, then bundles the guest (the S5 pipeline, plus a production-ABI entry). It appends the program to FeltKit's guest engine as the `appboundry.program` section, FeltKit's format. It writes `manifest.json`:
  - functions `eve:deliver` and `eve:answer`, agent deliveries keyed `<application>.<conversation>`;
  - interfaces `actions`, `agents`, `identity`, `model`, `sessions`, and `capabilities` with `requires` from the app's `appboundry.json`.

  The engine is an input file, so eve takes no FeltKit or FeltDB dependency.

- **Keep list.** It is derived from the compiled agent's module map and eve's framework registry. A tool whose closure needs a Node built-in the guest lacks is refused, with the tool and the built-ins named. eve's bash, file, web and `sleep` tools are refused that way; they also need a sandbox and network that AppBoundry does not offer.
- **Verified** (Node v22.23.5, 4 vCPU Xeon @ 2.10 GHz):
  - AppBoundry's `parseManifest`, `artifact verify` (the program loads in the guest and describes the manifest's functions) and `artifact inspect` accept the minimal and the framework-tools agents;
  - `agents@2`, a missing `agents@1` or `actions@1`, and functions that differ from the program are refused;
  - no Node built-in is on eve's turn path, the artifact carries no credential or build-machine path, and rebuilds are byte-identical;
  - on AppBoundry's production `ArtifactHost`:
    - deliveries with the bound model, and per-session history;
    - a capability call through `capability.invoke`, keyed by the tool call;
    - approval, then exactly one call; an uncertain outcome reported to the model;
    - restore by a new host over the same state;
    - refusal of a mismatched session and of an unpermitted caller;
  - the eve-host-boa suites against the extracted program: 37/37 (the harness needs a keepalive, see below);
  - program 4.81 MB, built in about 3 s; load 13.3-14.3 s, against 13.9 s for the S5 program on the same machine (S5's 7.8-8.6 s was measured on Node v26); restore 9 / 136 / 445 ms for 0 / 80 / 400 stored lines; memory 209.5 MB, under 256 MiB.
- **Found:**
  - The host performs an action's requests one at a time and answers them together. A timer issued beside other work (eve's timeouts) held that work back, so the guest keeps its own clock and asks for `timer.sleep` only when nothing else is outstanding (at most 60 s).
  - The eve-host-boa harness's unref'd timers let Node exit mid-turn when nothing else holds the event loop. This fails `boa.test.mjs` on main with the S5 program too; it is an AppBoundry experiment fix, outside S6.
- **Not done here:**
  - eve's CI does not run these suites; they need `EVE_APPBOUNDRY_ENGINE` and a built AppBoundry checkout until a published AppBoundry serves `agents@1`, `sessions@1` and `model@1`;
  - eve exports no compile entry, so the producer imports eve's built `compiler/compile-agent.js`.

**S7: Eve `.app` runs on `appboundry-host` as the organization's application.** eve2 and AppBoundry. Done, in review.

- **Scoped restoration (eve).** `createEveHost({ restore: { connection } })` restores and serves one application
  conversation: only the stored session holding that conversation's token is restored, and `connect` refuses any
  other conversation. Without `restore`, every stored session is restored, as before. The guest creates eve this way
  for each instance, and refuses a delivery whose stored session it cannot restore (`SESSION_UNRESTORABLE`), leaving
  the record as it was.
- **Lane-scoped `sessions@1` (AppBoundry).** Inside an agent delivery, `sessions@1` reads, writes and lists only the
  sessions of the delivery's lane, which the host validated. Another lane's session, or one written outside any lane, is
  refused (`FORBIDDEN`), unchanged. The host supplies the scope, so a guest cannot widen it.
- **Draining shutdown (AppBoundry).** `ArtifactHost.close` refuses new calls and waits (default 30 s) for running
  calls, so a delivery's acknowledged session writes are stored before the process exits.
- **Verified in the production host** (`packages/eve-appboundry/test/lifecycle.test.mjs`, real host processes, an
  artifact directory holding only `manifest.json` and `module.wasm`, Node v26.13.1):
  - install and verify;
  - deliver and continue, an authorized capability call, an approval;
  - idle release and restore;
  - `SIGKILL` with a capability call in flight and an approval pending;
  - restart restoring only the session delivered to: the in-flight call is reported as uncertain, not repeated, and no
    other conversation reaches the model;
  - the other sessions' FeltDB records unchanged by version;
  - the approval answered after the release and the kill, its call run once;
  - clean shutdown with every acknowledged line stored;
  - two sessions independent, one session's deliveries serialized, a close that waits for the turn in flight, a
    corrupted checkpoint refused and left unchanged.
- **Final scenario steps 1-3 and 11-14** pass against the artifact. The steps are: one organizational principal
  (`org-eve`), the verified artifact, run by the host, `SIGKILL` and restart, the right conversation restored, the
  interrupted effect not repeated and reported, idle release with the state kept.
- **Measured on the production host** (Node v26.13.1, 4 vCPU Xeon @ 2.10 GHz, 256 MiB guest limit):

  | Measurement                 | Result                                                                               |
  | --------------------------- | ------------------------------------------------------------------------------------ |
  | Host open (warms one guest) | 7.8 s                                                                                |
  | Instance start, new session | 7.7 s                                                                                |
  | Delivery, new session       | 8.2 s                                                                                |
  | Warm delivery               | 346 ms                                                                               |
  | Restore on a new instance   | 27 ms (4 turns), 156 ms (20 turns), after the 7.5-7.7 s instance start               |
  | Two new sessions at once    | 8.3 s wall                                                                           |
  | Guest memory                | 209.6 MB per instance, no memory faults                                              |
  | Process RSS                 | 683 MB open, 901 MB one session, 1,129 MB three instances, 586 MB after idle release |

  The program loads in 7.4-8.0 s, against 7.6-8.4 s for the S5 program on the same machine.

- **eve's tools.** Of eve's own tools, only `ask_question` and `no_reply` are supported, verified on the production
  host. The producer refuses each other one with what it needs:
  - a sandbox: `bash`, the file tools, `glob`, `grep`;
  - network access: `web_fetch`;
  - a provider tool inside the model call: `web_search`;
  - durable child sessions: `agent` (D5);
  - the Workflow runtime: `sleep`.

  Declared subagents are verified only in the experiment harness. The catalog tools, `workflow` and `agent_router` are
  not built or verified. See `packages/eve-appboundry/README.md`.

- **Not done here:**
  - eve's CI does not run these suites; they need FeltKit's engine and an AppBoundry checkout until AppBoundry
    publishes `agents@1`, `sessions@1`, `model@1` and `capabilities@1`;
  - each new session lane pays the cold start;
  - `sessions@1` on a remote FeltDB server is still verified by contract test only.

**S8: application connections and acting identity.** AppBoundry, eve2. Done, in review.

- **Implemented:** `connections@1` in `appboundry-host` (records, assertion verification, replay store, lane rule, per-call AuthBoundry decision, ledger evidence, admin channel and CLI, `--authority`); the eve guest takes the application from the connection and the person from the verified actor.
- **Verified** in a real host process with the real AuthBoundry (`@authboundry/local`) and two applications: the 15 acceptance requirements in `packages/eve-appboundry/README.md`, including disconnect and reconnect, idle release, `SIGKILL` and restart, revocation, and uncertain outcomes.
- **Not verified:** a deployed AuthBoundry; assertions signed by a real FeltKit application (S9); key rotation (keys are operator-set PEMs, no JWKS).

**S9: FeltKit organizational Eve client.** FeltKit. Blocks.

- Replace the per-app `EveHost` path, for an app that names an organizational Eve, with a client of `agent-connections@1`.
- Per-app keys (a JWKS by `kid`) instead of one env key; sign the person assertion `connections@1` verifies (`iss feltkit:<app>`, `aud` the agent, short-lived, unique `jti`).
- Context comes from the existing delivery fields.
- Check "issuer still holds the grant" on every `/invoke` (gap 1.3).
- Tests for `feltkitSessionAccess()`.
- **Prerequisites:** S8 and an eve release with rkendel1/eve2#37.

**S10: operations.** AppBoundry (and FeltKit where it surfaces state). Required for the first production version.

- Configuration and secrets supplied by bindings, never in the artifact.
- Upgrade and rollback of the Eve `.app`. A checkpoint version gate: restore refuses an unreadable checkpoint (S1) and the deploy refuses a downgrade across versions.
- Backup and restore of `sessions@1` contents.
- Surfacing refused restorations and uncertain effects.
- Usage and lifecycle observability.

**S11: Meetings and a second FeltKit app on the organizational Eve.** meetings, feltkit-eve, FeltKit. The final scenario.

**Later, not blocking:** D5 (child sessions, workflow-tool runs, timers durable); deliveries accepted mid-turn made durable through the inbox `keep` hook (`execution/in-process/inbox-transport.ts`); proactive work; organization-wide administration UI.

## 5. Status

| Slice                                        | Repository                            | Status                                       | PR                                                        |
| -------------------------------------------- | ------------------------------------- | -------------------------------------------- | --------------------------------------------------------- |
| S1 Durable host sessions                     | eve2                                  | Done                                         | #39                                                       |
| S2 `sessions@1`                              | appboundry                            | Done                                         | appboundry #111, eve #41                                  |
| S3 Model access (`model@1`)                  | appport-services, feltkit, appboundry | Done; `@appport/services` 0.23.0 unpublished | appport-services #56, appboundry #112, #113, feltkit #175 |
| S4 Agent lifecycle, timers, capability fetch | appboundry                            | Done                                         | appboundry #114                                           |
| S5 Cold start                                | appboundry / eve2                     | Done in the harness; host execution in S7    | appboundry #115                                           |
| S6 `.app` producer                           | eve2                                  | Done                                         | eve2 #44                                                  |
| S7 Eve `.app` on `appboundry-host`           | eve2, appboundry                      | Done, in review                              | eve2 #45, appboundry #116                                 |
| S8 Application connections, `actingAs`       | appboundry, eve2                      | Done, in review                              | appboundry, eve2 (this branch)                            |
| S9 FeltKit organizational client             | feltkit                               | Not started                                  |                                                           |
| S10 Operations                               | appboundry, feltkit                   | Not started                                  |                                                           |
| S11 Real applications                        | meetings, feltkit-eve, feltkit        | Not started                                  |                                                           |

## 6. Final acceptance scenario

These steps run against the real artifact. **A** means automatable in `appboundry-host` tests; **D** means a deployment-level demonstration.

1. The organization has one Eve application principal. (A)
2. Eve is built as `module.wasm` plus a valid `appboundry.app/1` manifest, and `appboundry verify` passes. (A)
3. `appboundry-host` loads and runs it. (A; deployed: D)
4. Two FeltKit applications connect through `agent-connections@1`. (A with fixture apps; D with Meetings and a second app)
5. Each supplies its own context and authorized capabilities. (A)
6. Conversation continuity holds per application and conversation. (A)
7. No context or history crosses connections, including by session ID. (A)
8. A person's identity and delegated authority are checked on each delivery. (A)
9. A revoked person or grant cannot continue with a previously valid session identifier. (A)
10. Eve performs an authorized capability operation, recorded in the outbound ledger. (A)
11. The host is SIGKILLed and restarted. (A)
12. Eve restores and resumes the right conversation (`EveHost.restoration`). (A)
13. An interrupted effect is not repeated, and the model is told. (A)
14. An idle instance is released; its identity and state remain. (A, with resource measurement)
15. An application reconnects without provisioning another Eve. (A)

## 7. Operational readiness

**First production version:**

- **Provisioning and administration:** the organization deploys one Eve `.app` through the deploy contract.
- **Configuration and secrets:** models and secrets come through bindings (S3, S10), never in the artifact.
- **Connecting applications:** an operator connects each application (`appboundry admin connections`); its people act only under AuthBoundry delegations, checked per call (S8).
- **Context and capabilities:** applications declare capabilities through AppPort requirements and offers. Context travels per delivery (S9).
- **Authority:** revocation is through AppBoundry grants and FeltKit grants, checked per call.
- **Backup:** `sessions@1` contents are backed up with the host's FeltDB (S10).
- **Upgrades:** go through the deploy contract with a checkpoint-compatibility gate.
- **Surfacing problems:** refused restorations, uncertain effects (reported to the model and recorded as call facts) and resource usage are surfaced to operators.
- **No per-application processes:** there is no Eve process per application.

**Later:**

- organization-wide administration UI;
- multi-host execution;
- proactive or scheduled work.

## 8. Next implementation prompt (S2)

> **Repository:** `rkendel1/appboundry` (work on the session branch; open a PR; do not merge).
>
> **Objective.** Add a `sessions@1` host interface to `appboundry-host` that gives an agent guest durable, private
> session storage. Its operations are exactly the `EveHostStore` contract that `eve/experimental/host` consumes:
>
> - `sessions.appendLine(sessionId, index, line)`: rejects an index that is not the next one, and resolves only after
>   commit;
> - `sessions.readLines(sessionId)`;
> - `sessions.saveSession(sessionId, record)`: replaces the record, and resolves only after commit;
> - `sessions.readSessions()`.
>
> **Prerequisites.**
>
> - rkendel1/eve2 (the PR adding `research/organizational-eve-roadmap.md`) is merged.
> - Decision D2 is confirmed: a host-owned store, private to the application and not exposed through `db.*`.
>
> **Grounding.** Read the following before writing code:
>
> - the roadmap §1.2, §3 D2 and §4 S2;
> - `packages/appboundry-host/src/manifest.ts` (`SUPPORTED_INTERFACES`, `parseManifest`);
> - `host.ts` `#operate`;
> - `collections.ts`;
> - `experiments/eve-host-boa/host/file-store.mjs` (the reference implementation and its `store.*` operation shapes);
> - `test/restart.test.mjs`.
>
> **Acceptance.**
>
> 1. A manifest may declare `sessions: 1`. An undeclared guest calling `sessions.*` is refused with a clear error.
> 2. Storage is host-owned FeltDB, keyed by application. A second application cannot read or write the first's
>    sessions.
> 3. Each write is durable before the operation resolves. A new host process on the same state reads back exactly
>    what was written.
> 4. An out-of-order `appendLine` is refused and changes nothing.
> 5. `docs/artifact-formats.md` documents the interface.
> 6. A probe-guest test covers 1-4. A restart test runs the eve-host-boa guest's restart scenarios against
>    `sessions.*` served by `appboundry-host` instead of the experiment's file store. If the guest cannot yet run
>    under `appboundry-host` because S3/S4 are missing, run those scenarios through the experiment harness with the
>    new store implementation, and say so.
>
> **Non-goals.** `model@1`, timers, the agent lifecycle, packaging Eve as a `.app`, FeltKit changes, any change to
> eve's `EveHostStore` contract.
>
> **Report.** What is verified on `appboundry-host` versus the experiment harness; exact test results; anything in the
> contract that needed to change, with evidence.
