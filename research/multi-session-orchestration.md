---
issue: "none: provider-neutral multi-session orchestration (durable child sessions)"
status: in-progress
last_updated: "2026-11-27"
---

# Provider-neutral multi-session orchestration

Goal: eve owns what a child session means: its identity, ownership, authority, delivery, completion, cancellation and recovery. Each execution host carries out those semantics with its own mechanics. An organizational eve on AppBoundry must coordinate children without Workflow and without weakening S8's application isolation.

This document covers the audit of eve2 main `067aba6` and AppBoundry main `6a0219a`, the contract, the authority rules, the recovery design, and what is verified and what is not. Durable child recovery and parent-turn recovery on the in-process host are implemented. AppBoundry child execution is designed below, not yet implemented.

## Audit: how child sessions work today

- **Starting a child.** An `agent` tool call starts a task: a workflow-tool run of the framework body `serveAgentTool` (`runtime/subagents/workflow.ts`).
  - The run's first `receive()` gets the call, and `ctx.agent(name).send(message)` starts or reuses the child session, then awaits `result()`. `ctx.reply` sends the reply to the parent through the run-message protocol (`execution/tools/workflow/messages.ts`, applied by `SessionTurnHost.applyRunMessages`).
  - The task's hook token is deterministic: `eve:task:<sessionId>:<taskId>` (`execution/tools/workflow/start.ts`).
- **Durable records in the parent.**
  - Facts: `task.started {taskId, startedBy, kind: "agent"}`, `child.opened {sessionId, owner, name}`, and `child.sent {sessionId, childDeliveryId, callId}` per call.
  - State: the task table (`execution/tasks/table.ts`) holds the run address, pending calls and results.
- **Workflow.** The serve run is a Workflow run. Workflow journals and replays it, so a child's reply reaches the parent after a process dies. Remote agents (`execution/agent-sessions/steps.ts`) exist only here.
- **In-process.**
  - `execution/in-process/runs.ts` runs the same serve body in memory, with hooks opened `keep: KEEP_NOTHING`. Children are real sessions created through the host's own runtime (`localSessions.start` → `createSession`). Before the EVE stage below they were **not** persisted: `bootEntry` tracked only sessions owned by a person or by nobody, and a child's owner is `{ root }`. #51's first version of this document said otherwise, which was wrong.
  - The bridge is not: after a process dies, the parent never hears the child.
  - Remote agents and tools that start, send to or read other sessions are refused (`NO_STEP_RUNTIME`, `recordRemoteBinding`).
- **AppBoundry.**
  - The producer refuses the `agent` tool at build time (`packages/eve-appboundry`), because no host keeps a child durably.
  - In `sessions@1`, a session that does not exist yet is bound to the lane that first writes it, and every later access from another lane is `FORBIDDEN` (`appboundry-host/src/sessions.ts`, `#inLane`, `laneOf`). So a child created in lane `meetings.weekly` belongs to that lane. Child persistence therefore needs no `sessions@1` change, and lane isolation holds.
  - What is missing is execution. A child's turn runs in the background of the parent lane's instance, which the host may release as idle mid-turn. A scoped restore (`restore: { connection }`) restores the conversation's session but not the children in its lane.

## Verified

The session-host battery case: the process dies while an `agent` child works, and the parent must still hear the child's reply after restart. It runs under the declared capability `durableChildren`.

| Host                            | Result                                           |
| ------------------------------- | ------------------------------------------------ |
| Workflow (local world)          | pass                                             |
| in-process with a durable store | pass after the EVE stage below; it failed before |
| in-process                      | not durable, so skipped                          |

## Contract

The existing `Runtime` (`channel/types.ts`) is the cross-session contract: `createSession`, `dispatchSession`, `getEventStream`, `resolveContinuation`. eve adds no second session system. The child semantics eve owns:

1. **Identity.** A child is a session with its own durable id, never a new organizational eve. Its parent relation is recorded by the parent's `child.opened`. The host binds the child to the parent's owner: on AppBoundry the lane, otherwise the parent's session owner key.
2. **Delivery.** Work reaches a child only as a delivery whose id the parent records (`child.sent`). A delivery repeated with the same id is admitted once.
3. **Completion.** A child turn's settlement is durable in the child's stream. The parent's task call is settled at most once from it: settlement is idempotent by call and run.
4. **Cancellation.** Cancelling the parent's task cancels the child's turn (`cancel` command). Cancelling the parent session ends its working tasks and their children's turns. An ended child is never restarted.
5. **Recovery.** After a process dies, each working `agent` task is re-attached from the parent's durable records (below). No message is resent and no child work is repeated.
6. **Limitation reporting.** A host that cannot keep children durably says so: `durableChildren: false`, and a refusal that names the capability. It never silently degrades.

## Ownership and authority

| Identity               | Source                                             | A child                                                                         |
| ---------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------- |
| organizational eve     | the deployment (`agent:org-eve`)                   | is the same eve, not a new identity                                             |
| application connection | the host's connection record (S8), from the caller | inherits the parent's connection; cannot name another                           |
| calling principal      | host authentication                                | none of its own: its deliveries come from the parent through the host           |
| acting person          | the verified per-delivery assertion (S8)           | inherits the parent's verified actor for that delivery; the model cannot set it |
| session                | the host, from the parent's owner or lane          | bound to the parent's lane or owner, unreachable by id from elsewhere           |
| execution identity     | the provider (`runId`)                             | provider metadata, never authoritative eve state                                |

Capabilities are checked at invocation as in S8: the connection's capabilities, then AuthBoundry `on_behalf_of` the actor at call time. A child's capability call passes the same check, so disconnect and revocation stay effective across restoration. A child receives only its task message and the parent's verified context for that delivery, not the parent's transcript.

## EVE stage: re-attach from durable facts (implemented)

No replay of the serve run, and no new session system.

### Persistence

- A child session is checkpointed like any session, with `ownerKey: { root }`.
- A scoped restore also restores the sessions rooted in what it restored.

### What restore does

For each restored parent, in `execution/in-process/runtime.ts` `restoreEntry`:

1. **Facts first.** Calls with a `call.settled` fact and tasks with a `task.ended` fact are dropped from the restored task table (`settledByFacts`). The event lines are committed before the checkpoint, so they are the settlement authority when the checkpoint lags.
2. **Open agent tasks.** A task with `kind: "agent"` that is not cancelled and has pending calls is adopted (`adoptAgentTasks`). Before the parent runs, the host records a fresh run on the task, under the task's deterministic hook token `eve:task:<session>:<task>`. A late message from the dead run then fails `isActiveTaskRun` and is dropped.
3. **Child link, in order:**
   - the parent's `child.sent` for the pending call;
   - else the child's own durable record: a session whose subagent adapter state names this parent and this call. That is needed because the parent can die before it applies the run's `agent-started` and `agent-sent` messages.
4. **Recovery** (`execution/in-process/reattach.ts`) re-opens the task hook and sends `started`. It then reads the child's stream with the same `turnSummary` that `Delivery.result()` uses, waiting until that delivery settles, and settles the parent's call through the existing run-message protocol:
   - **completed:** `reply` for the pending calls, then `outcome: completed`. A follow-up call that arrived meanwhile gets `outcome: failed` ("call without taskId to continue").
   - **failed or cancelled child turn:** `outcome: failed` with the same message a live serve run gives.
   - **`end` or `cancel` on the task hook:** cancels the child's turn, then `outcome: cancelled`.
   - **no link:** `outcome: failed`, saying eve could not confirm whether the agent received the message. No new child is created.
5. **Checkpointing parked messages.** The session program now checkpoints after applying a run message while parked (`execution/session/program.ts`), so a settlement a parked parent applies is durable. Workflow has no checkpoint sink, so this does not change its behavior.

### Settlement semantics

- **Child completed:** the child's `delivery.settled` and `turn.settled` in its own durable stream.
- **Reply delivered:** the parent's inbox received the run message. That is not durable by itself.
- **Call settled:** the parent's `call.settled` fact.

Recovery acts only when the parent's facts show no settlement. The parent applies a `reply` only for pending calls of the active run, and an `outcome` only for the active run. So a duplicate or late message, or a second recovery after another restart, settles nothing.

### Verified on the durable in-process host

Process death and restart, `internal/testing/session-host/child-recovery.integration.test.ts`:

- a running child, then two more restarts: the call settles once, there is one child, and the child received one delivery;
- a child that finished before the parent applied its reply;
- recovery itself interrupted by another restart;
- a child turn that fails;
- a parent cancelled during recovery: the child's turn is cancelled and the call is `interrupted`;
- a missing link: an explicit failure, and no new child.

### Not covered

- **Usage** a child spent before the restart is not re-counted by recovery.
- **A child turn awaiting a person's input** after the restart is not relayed to the parent: recovery waits.
- **Authored workflow-tool runs** remain D5. After a restart they now end explicitly (see below) instead of silently.

## EVE stage: durable parent turns and child dispatch (implemented)

A restored parent continues an interrupted turn, and child work is dispatched at most once across process death. The parent's stored session record and its event lines are the only authorities; there is no new store.

### Durable continuation (`openTurn`)

| Field        | Written                                                   | Restore does                                                    |
| ------------ | --------------------------------------------------------- | --------------------------------------------------------------- |
| `delivery`   | before a turn's first step (existing)                     | retries that step                                               |
| `waiting`    | before a wait on calls (the dispatch intent) or on tasks  | resumes the wait; a calls wait with `dispatch: true` dispatches |
| `dispatched` | after dispatch planned the runs, before any run starts    | resumes the wait with the recorded results; dispatches nothing  |
| `step`       | after the wait resolved, before the step that consumes it | runs that step with the recorded input; never re-derives it     |

An unreadable continuation makes restore refuse the session, with a reason.

### Dispatch protocol (in-process host)

```
parent step ──► A: waiting {calls, dispatch:true}            intent, nothing started
            ──► dispatchRuns: plan runs, record run addresses, defer every task run
            ──► D: waiting {dispatch:false} + dispatched {results, pending}
                   + launches [{runId, taskId, input}]       one atomic record write
            ──► start the deferred runs                       external execution begins here
            ──► publish task.started / call.started
child boot  ──► child record + first checkpoint              one atomic write
            ──► parent launch acknowledged {child}            before the child runs
            ──► child turn
parent      ──► step: next step input                         then the step
```

- **No run starts before D lands.** If the D write fails, nothing was started.
- **A child exists durably exactly when it can be restored.** Its record and first checkpoint are one write.
- **Acknowledgement precedes the child's turn.** A launch without `child` therefore proves the child never ran.
- **Publication is idempotent.** On a waiting restore, the facts the stream holds past the checkpoint are folded into the projection, and `call.started` is published only for calls still `requested`.
- **Results survive checkpoint lag.** `settledByFacts` now rebuilds a task's result from its `call.settled` fact, so a reply applied after the last checkpoint still reaches the model.
- **Launches end** when their task has no pending calls in a checkpoint.

### Restore decision per open task

| Durable evidence                                           | Outcome                                                 |
| ---------------------------------------------------------- | ------------------------------------------------------- |
| call still in an undispatched intent                       | the resumed turn dispatches it                          |
| a child record linked by `child.sent` or its adapter state | re-attach (EVE stage above)                             |
| a launch, no acknowledgement, no child facts, no record    | confirmed not delivered: relaunch from the stored input |
| acknowledged or `child.opened`/`child.sent`, but no record | unknown: explicit failure, no new child                 |
| a non-agent task with a run                                | unknown: explicit failure, not run again (D5)           |
| a call running a non-task run when a wait is restored      | unknown: `TOOL_OUTCOME_UNKNOWN`, not run again          |

A session whose record or checkpoint is unreadable is refused, and so is every session whose parent or root is refused. They stay stored and unrun, so a repaired parent restores them later.

### A child's reply during a running step

A reply that arrives while the parent's model step runs is applied at that step's boundary, with or without a restart. This was already true on `main` before turn recovery. The earlier test that expected settlement while the parent's model hung forever passed only because the restart dropped the parent's turn. It is replaced by a test that holds the parent's step across the restart, asserts nothing settles early, then releases it and asserts one settlement and a completed turn. A no-restart control test pins the same contract.

### Verified (`internal/testing/session-host/`)

`parent-turn-recovery.integration.test.ts` uses boundary-injected crashes: the test store fails at a chosen record or line write, before or after it lands, and refuses every later write from that process. Each case asserts:

- the turn completes once, with the final reply;
- every call is requested once and settled once;
- one child per helper, and one delivery to each child;
- every child model call is accounted for by its one durable reply or by an `abandoned` attempt;
- after a further restart, nothing runs again.

| Death point                                                       | Restarts |
| ----------------------------------------------------------------- | -------- |
| before the dispatch intent is durable                             | 1        |
| after the intent, before any child exists                         | 2        |
| after dispatch results and launches are durable, before the run   | 1        |
| after the child exists, before the parent acknowledges it         | 1        |
| after the child admitted its delivery, before the acknowledgement | 1        |
| before the parent records `child.sent`                            | 1        |
| while the child's model call runs                                 | 2        |
| after the child completed, before the parent settles the call     | 2        |
| after the parent settled the call, before its continuation        | 1        |
| between starting two children                                     | 1        |

The same file also covers:

- death during the continuation step, and death while the child still runs;
- a child that finished before recovery;
- five restarts, the last two after completion;
- two children, and one child failing while the other succeeds;
- Alice cancelling after restore;
- a corrupt continuation, refused with its child across two restores;
- a lost workflow-tool task ending as unknown.

`child-recovery.integration.test.ts` keeps its earlier cases and adds the boundary contract above.

These are in-process crashes against an in-memory store, not OS kills.

### Remaining limits

- A child whose lines were written but whose record was not has no effects and is not restored; its lines remain.
- `receive` calls (a follow-up to a running agent task) send commands during dispatch, before D. A restart there may resend them.
- A restored wait re-answers task tool calls (`task_wait`, `task_cancel`).
- A refused parent's children are reported only by an unscoped restore.

## AppBoundry: durable children with `agents@2` (implemented)

eve's `agent` tool now runs on AppBoundry. The host contract and the options it rejects are in AppBoundry's
`docs/architecture/agent-work-obligations.md`.

### Why not `agents.keepLane`

A guest makes progress only while the host drives one of its invocations. A kept lane holds an instance that runs
nothing, so it would not finish the work. It would also keep compute allocated and still need persistence to survive a
restart.

Per-child host records were rejected as well. They would duplicate eve's launch and child records, which the host
cannot interpret, and the host could do only one thing with any of them: drive the lane.

### The contract

- **Obligation.** Before any invocation in a lane runs, the host records that the lane has unfinished work.
- **Settle.** eve's guest calls `agents.settle` after `eve.idle()`. The host removes the obligation only if that
  invocation returns.
- **Resume.** An open obligation is resumed through `eve:resume`: after a failed or unsettled invocation, with backoff,
  and at every host start. The host invokes it as the opening delivery's principal and verified actor, only while the
  connection is active. `eve:resume` restores the lane's sessions with a scoped restore, so eve's own recovery
  (re-attach, relaunch or explicit failure) does the rest.
- **Cancel.** `eve:cancel` cancels a conversation's turn and the work it started, through eve's durable facts.
- **Ownership.** The host owns only whether a lane has unfinished work. eve owns what that work is.
- **Producer.** It builds the `agent` tool, declares `agents@2` with `eve:resume` and `eve:cancel` only for an agent
  that has the tool, and keeps every other agent on `agents@1`. A host without `agents@2` refuses such an artifact at
  load.

### Verified on real host processes (SIGKILL)

`packages/eve-appboundry/test/durable-children.test.mjs` covers each of these cases:

- the obligation is registered, and two children run in one delivery;
- death before any child exists;
- death while the child's model call runs;
- restore while the child still runs;
- a child that finished before the death;
- repeated deaths, with one child done and one pending;
- a delivery that runs out of time: its lane is released, and the resume runs on a new instance;
- a missing child record: explicit failure, no new child;
- a child's interrupted capability call: reported as abandoned, never repeated;
- cancellation: durable across a death;
- a disconnected connection: its lanes wait, and resume on reconnect;
- a revoked connection: its lanes are never resumed;
- two applications' lanes resumed after one death.

Each case asserts exactly one call settlement, one child and one delivery per helper, and every child model call
accounted for.

### Limits

- **A child that waits for a person's input** is not relayed to the parent. The lane settles, since nothing is
  running, and the parent's call stays pending until the child is answered.

## AppBoundry: interruptible cancellation with `agents@3` (implemented)

Under `agents@2`, `eve:cancel` waited behind the delivery or resume it was meant to stop. AppBoundry's
`docs/architecture/agent-cancellation.md` defines the contract.

- **The host's part.** It records the cancellation on the lane's obligation, then stops every invocation of the lane
  accepted before it, without waiting for the lane:
  - queued ones never start;
  - the running one's model and capability calls are aborted, and its instance is terminated.

  It then runs `eve:cancel` first. Until `eve:cancel` settles the lane, it is the only function the host resumes there.

- **eve's part.** `eve:cancel` restores the conversation with `restore: { connection, cancel: true }`. The open turns
  start with their cancellation already aborted, so they end `cancelled` without a step. Open calls settle
  `interrupted`, the children's turns end `cancelled`, and no task is relaunched. eve's facts are the one authority for
  whether the turn ended `cancelled` or `completed`.
- **What cannot be undone.** A capability request that had already left is recorded `unknown` and never resent. A
  provider that keeps generating after the abort is no longer read.

## Follow-up inventory (not implemented here)

| Feature                                   | eve owns                                                               | The provider owns                            | Workflow today                                                                                         | Needed elsewhere                                                                                                                                        |
| ----------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Durable timers (D5), delayed continuation | that a sleeping turn or task resumes at or after its deadline, once    | storing the deadline and waking the session  | Workflow `sleep`, `storedWaits`                                                                        | a deadline in the durable session record; AppBoundry `agents@1` `timer.sleep` extended to a host-kept wake after restart                                |
| Workflow-tool timer recovery              | that a run's sleep resumes after a restart, without repeating effects  | journaling a run                             | Workflow replay                                                                                        | either re-attach-style recovery for framework bodies or a host journal; authored bodies need idempotency declarations                                   |
| Schedules                                 | which sessions a schedule opens, and when; at most once per occurrence | firing the occurrence                        | `runtime/schedules/durable/*` through Workflow                                                         | a host cron or job capability (AppPort Services jobs, AppBoundry `jobs`) driving `dispatchSession`                                                      |
| Connection events                         | that an external event becomes a delivery to its owner session         | holding the event owner and its subscription | `DurableHost.connectionEvents` (Workflow)                                                              | a host-held owner record and a webhook route served by the host                                                                                         |
| Provider routes                           | none                                                                   | serving them                                 | `eve-channel/index.ts` mounts `/.well-known/workflow/*` webhooks and the stub-inspection routes always | mounted only when the installed durable host is Workflow; the host inventory (`framework/host-inventory.ts`) already tags them `capability: "workflow"` |
