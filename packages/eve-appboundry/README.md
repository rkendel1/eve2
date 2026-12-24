# @eve/appboundry

Internal, unpublished. Produces the organization's eve agent as an AppBoundry application artifact
(`appboundry.app/1`): the agent's compiled form, bundled as a guest program for FeltKit's Boa engine, in the format
FeltKit's `--target appboundry` writes and AppBoundry's host loads. Roadmap slice S6
([research/organizational-eve-roadmap.md](../../research/organizational-eve-roadmap.md)).

## Command

```sh
node packages/eve-appboundry/src/cli.mjs build <app> --out <dir> --engine <engine.wasm> [--report <file>] [--json]
```

- `<app>` is the agent's app root: `agent.ts` (or `agent/`), its tools, and `appboundry.json`.
- `--engine` is FeltKit's guest engine, `appboundry/engine.wasm` in `@feltdb/feltkit` (0.5.4 has sha256
  `4d4b62d7…66bc4`). `EVE_APPBOUNDRY_ENGINE` can supply it instead. eve does not depend on FeltKit, because FeltKit
  depends on FeltDB, so the engine is an input file.
- Exit codes: 0 built, 1 refused (`error <CODE>: <reason>` on stderr), 64 usage.

### Prerequisites

- eve built (`pnpm --filter eve build`); the producer runs the eve the app resolves, and its compiler.
- The app's dependencies installed.
- `appboundry.json` at the app root:

```json
{
  "application": { "id": "org-eve", "name": "Organization eve", "version": "1.0.0" },
  "requires": [
    { "name": "repo.changes.get", "versions": "1", "purpose": "Reads a prepared change" }
  ]
}
```

It names the one organizational eve and the application capabilities its tools call. eve's compiled agent has no
notion of AppBoundry capabilities; a tool calls one through `https://capabilities.invalid/invoke` (see
`fixtures/minimal-agent/lib/capability.ts`), and the guest turns that into `capability.invoke`. AppBoundry refuses any
capability the manifest does not require, and the operator binds and grants each one.

### Output

- `<dir>/module.wasm`: the engine, byte for byte, plus one custom section `appboundry.program` with the program
  (UTF-8 JavaScript).
- `<dir>/manifest.json`: see below.
- `<dir>.report.json`, beside the artifact and not part of it: sizes, every kept and stubbed module and why, each
  tool's module and Node built-ins, the Node built-ins anywhere in the bundle. It is also written when a build is
  refused for its tools.

The same inputs give the same bytes. One input is the AI Gateway model catalog, which eve's compiler embeds with the
time it read it (`fetchedAt`, in the report's `modelCatalog`). A build that refreshes it differs from one that did not.
Set `EVE_MODEL_CATALOG=bundled` to build with the catalog bundled with eve, for byte-identical rebuilds. The program
names no build-machine path: the app root becomes `/appboundry/agent`.

## The manifest

| Field                | Value                                                                                                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `application`        | from `appboundry.json`                                                                                                                                         |
| `producer`           | `eve-appboundry` and the eve version                                                                                                                           |
| `functions`          | `eve:deliver { session, conversation, message, assertion? }` and `eve:answer { …, answers }`: actions with `agent: { session: "session", actor: "assertion" }` |
| `runtime.interfaces` | `actions@1`, `agents@1`, `connections@1`, `identity@1`, `model@1`, `sessions@1`; `capabilities@1` when `requires` is not empty                                 |
| `requires`           | from `appboundry.json`                                                                                                                                         |
| `identity.roles`     | `member: ["eve.deliver"]`, which the delivery functions need; `auditor: ["eve.inspect"]`, which `eve:definition` needs                                         |
| `permissions`        | no collections, services, network or filesystem                                                                                                                |
| `omitted`            | what the agent configures that the artifact does not carry: the model (a reference; the deployment binds it), the sandbox, eve's channels                      |

A delivery's `session` must be `<application>.<conversation>`, where `<application>` is the connection the host
matched to the caller (connections@1), so agents@1 serializes each conversation on its own lane. The guest refuses any
other value, and no argument names the application. eve's `auth` is the person the host verified from `assertion`, or
else the principal the host authenticated, never an argument.

How the guest uses each interface:

- **sessions@1** holds eve's session store: `appendLine`, `readLines`, `saveSession`, `readSessions`.
- **model@1** answers every model call with `model.generate`, against the model the deployment binds.
- **capabilities@1** carries the tools' capability calls, keyed `${session}:${callId}`. An `unknown` outcome reaches
  the model as "may or may not have taken effect".
- **timer.sleep** (agents@1) runs eve's timers, on the guest's own clock.

The clock matters because the host performs an action's requests one at a time and answers them together. A timer
issued beside other work, such as the 10-minute timeouts eve races against model calls, would hold that work's
answer for its whole length. So a timer is a deadline the guest checks whenever it runs. The guest asks for a single
`timer.sleep` to the nearest deadline (at most the host's 60 s) only when nothing else is outstanding.

## What the agent's tools do to the bundle

The bundle is one script, so everything in it is parsed and evaluated at every cold start. A module eve loads only on
demand (`import()`) is bundled only when kept. Otherwise it is a stub that throws, naming itself, when imported. A
module reached through a static import is never stubbed.

The keep list is derived, not configured:

1. **The host base**, which every agent needs. `definitions/compiled-agent.js` is loaded for every session turn.
   `execution/sandbox/ensure.js` is loaded by the sandbox context provider on every turn.
2. **Every eve source the compiled agent's module map loads**: its sandbox, its channels, its default and framework
   tools. They are read from `.eve/compile/module-map.mjs` and mapped to modules through eve's framework registry
   (`framework/sources/registry.js`, `default-tools.js`). A source the registry does not name fails the build.

Each tool is then checked on its own module closure, and refused (`TOOL_UNAVAILABLE`) when the model could call it but
it could not run on AppBoundry:

- its code needs a Node built-in the guest lacks;
- it is one of eve's own tools (found through eve's `eve/tools/<name>` exports and its framework registry) that is not
  verified on AppBoundry's production host. Only `ask_question` and `no_reply` are; each other tool is refused with
  what it needs;
- it is a provider tool (`behavior.handling.kind: "provider-tool"`), which runs inside the model provider's call.

The error names each tool and its reasons, and says how to remove it. eve's turn path, the entry's static graph short
of the tools, may import no unimplemented built-in either. Tools the agent authors, such as the capability tools in the
fixtures, are the author's; they reach other systems through `capabilities@1`.

### eve's built-in tools on AppBoundry

`test/tools.test.mjs` builds an agent with each tool and checks the producer's decision; the two verified tools also
run on the production host there.

| Tool                                                   | On AppBoundry                              | What it needs                                                                     | Owner of the missing piece                                                                              |
| ------------------------------------------------------ | ------------------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `ask_question`                                         | supported, verified on the production host | nothing more: `eve:answer` carries the answer                                     |                                                                                                         |
| `no_reply`                                             | supported, verified on the production host | nothing more                                                                      |                                                                                                         |
| authored tools calling capabilities                    | supported, verified on the production host | `capabilities@1` (exists), declared in `appboundry.json`                          |                                                                                                         |
| `bash`, `read_file`, `write_file`, `edit_file`, `glob` | refused at build time                      | a sandbox, and `node:crypto` / `node:path` in its code                            | a new AppBoundry sandbox (workspace) capability, and an eve sandbox binding for it                      |
| `grep`                                                 | refused at build time                      | a sandbox                                                                         | as above                                                                                                |
| `web_fetch`                                            | refused at build time                      | network access, and `node:dns` for its destination check                          | none needed: other systems are reached through `capabilities@1`; a fetch capability is an application's |
| `web_search`                                           | refused at build time                      | a provider tool run inside the model call                                         | `model@1` (AppBoundry): it would have to run provider tools                                             |
| `agent`                                                | refused at build time                      | a child session per call, which the host does not keep durably                    | eve (roadmap D5: durable child sessions), then verification on AppBoundry                               |
| `sleep`                                                | refused at build time                      | the Workflow runtime (`node:async_hooks`, `node:crypto`, `node:url`, `node:util`) | eve: a host-timer implementation of workflow waits                                                      |
| `eve__search`, `eve__tool`, `eve__skill`               | not built or verified                      | deferred tools, connections or skills; connections reach the network              | not assessed in S7                                                                                      |
| `workflow`, `agent_router`                             | not built or verified                      | the Workflow runtime, as `sleep`                                                  | eve                                                                                                     |
| declared subagents                                     | verified only in the experiment harness    | in-process child sessions                                                         | verification on the production host                                                                     |

## Verify and inspect

AppBoundry 1.15.0 on npm predates `agents@1`, `sessions@1` and `model@1`. Until a release serves them, use a built
checkout of `rkendel1/appboundry`:

```sh
node <appboundry>/packages/appboundry/dist/bin.js artifact verify <dir>
```

```sh
node <appboundry>/packages/appboundry/dist/bin.js artifact inspect <dir>
```

`verify` checks the hashes and the program section. It then loads the program in the guest under the host's limits
and checks that it describes exactly the manifest's functions.

## Tests

```sh
EVE_APPBOUNDRY_ENGINE=<engine.wasm> APPBOUNDRY_CHECKOUT=<appboundry> pnpm --filter @eve/appboundry test
```

- `test/producer.test.mjs` (the engine): the section format, the declaration, the keep derivation, the manifest, no
  Node built-in on the turn path, no credential or build-machine path, the refusals, byte-identical rebuilds.
- `test/tools.test.mjs` (the engine; the checkout for its second part): the tool inventory above.
- `test/appboundry.test.mjs` (the engine and the checkout): AppBoundry's `parseManifest`, `artifact verify` and
  `artifact inspect`; refusal of `agents@2`, of a missing `agents@1` or `actions@1`, and of functions that differ
  from the program.
- `test/host.test.mjs` (the engine and the checkout): deliveries, a capability call, an approval, an uncertain outcome,
  restore by a new host, refusal of a mismatched session and of an unpermitted caller.
- `test/lifecycle.test.mjs` (the engine and the checkout): the production lifecycle below, in real host processes.
- `test/definition.test.mjs` (the engine and the checkout): the agent's definition across changes, in real host
  processes; see [The agent's definition](#the-agents-definition).
- `test/connections.test.mjs` (the engine and the checkout): two applications connected to one eve, in a real host
  process with the real AuthBoundry (`@authboundry/local`); see [Applications and acting identity](#applications-and-acting-identity).

- `test/acceptance.test.mjs` (the engine, the checkout and `FELTDB_REPO`): the production acceptance on Managed FeltDB
  below.
- `test/knowledge.test.mjs` (the engine and the checkout; `FELTDB_REPO` for its managed part): organizational knowledge
  in a real host process, and through the deployed runtime on Managed FeltDB across a `SIGKILL`.
- `test/impact.test.mjs` (the same): changes, impact assessments and their review in a real host process, and the
  Atlas change on Managed FeltDB, reviewed by another person and kept across a `SIGKILL`.
- `test/commitments.test.mjs` (the same): commitments, their lifecycle, health, accountability and context in a real
  host process, and the Northstar delivery on Managed FeltDB through an owner change, a blocked dependency, overdue
  and fulfillment, kept across a `SIGKILL`.

Without those variables the suites that need them are skipped, naming the variable. With `EVE_APPBOUNDRY_REQUIRED=1`
they fail instead. The "AppBoundry integration" workflow sets all three and runs the lifecycle, host, connections,
provider-trust, cancellation and definition suites against AppBoundry's current main. `test/provider-trust.test.mjs`
holds what the host must refuse: a provider that names another application or none, and plain HTTP without the opt-in.
`test/measure-host.mjs` measures the production host path.

## Operating it on AppBoundry

Deploy only the artifact directory, `manifest.json` and `module.wasm`. The host needs AppBoundry with `agents@1`
(`agents@3` for an agent with the `agent` tool), `concurrency@1`, `connections@1`, `sessions@1`, `model@1` and
`capabilities@1`, and FeltKit's engine is already inside `module.wasm`. Neither the eve
repository, pnpm, eve's compiler, FeltKit nor the build workspace is needed.

```sh
node <appboundry>/packages/appboundry/dist/bin.js artifact verify org-eve.app
```

The deployment binds what the artifact only names:

- **the model**, `ArtifactHost.open({ modelBinding })` or `appboundry run --model`: provider, protocol, model,
  endpoint, credential and allowed hosts;
- **each required capability**, `capabilityBindings`: the provider application, its URL, the credential and the grant;
- **the warm window**, `--agent-idle-ms` (default 60 000).

Each conversation is one session lane (`<application>.<conversation>`), on its own instance. The guest creates eve with
`restore: { connection }`, so a new instance restores only its conversation's session. The host scopes `sessions@1`
to the lane, so the instance cannot read, list or change any other. A stored session the guest cannot restore is
refused (`SESSION_UNRESTORABLE`) and left as it was. The delivery that starts an instance reports
`start: { loadMs, restoreMs, restored }`. The guest's clock advances with each host step, so a time inside one step
reads 0.

`test/lifecycle.test.mjs` runs, in real host processes from a directory holding only the two files:

1. install and verify the artifact;
2. open the host, deliver to a new session and continue it;
3. call a capability and wait for an approval;
4. release the idle instances, and restore a session on its next delivery;
5. `SIGKILL` the host with a capability call in flight and the approval pending;
6. restart and restore only the session delivered to: the in-flight call is reported as uncertain and not repeated,
   and no other conversation reaches the model;
7. find the other sessions' records unchanged, by FeltDB record version;
8. answer the approval after the release and the kill: the call runs once;
9. close cleanly, then find every acknowledged line stored and every conversation continuing.

It also covers:

- two sessions running independently;
- deliveries to one session serialized, each seeing the one before;
- a close that waits for the turn in flight;
- a corrupted checkpoint refused, with its record unchanged.

### Measured on the production host

`node --expose-gc test/measure-host.mjs` measures `ArtifactHost` with the minimal agent, on Node v26.13.1, 4 vCPU Xeon
@ 2.10 GHz, under the default 256 MiB guest memory limit:

| Step                                               | Time or memory                                                                                       |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Load the artifact (`loadArtifact`)                 | 35 ms                                                                                                |
| Open the host; it warms one guest as `verify` does | 7.8 s                                                                                                |
| New session: start its instance                    | 7.7 s                                                                                                |
| New session: eve's start in it (no session yet)    | 4 ms                                                                                                 |
| New session: whole delivery                        | 8.2 s                                                                                                |
| Warm delivery                                      | 346 ms                                                                                               |
| Two new sessions and one warm, at once             | 8.3 s wall (7.8 s, 8.3 s, 382 ms each)                                                               |
| Restore a 4-turn session on a new instance         | instance 7.7 s, then restore 27 ms                                                                   |
| Restore a 20-turn session on a new instance        | instance 7.5 s, then restore 156 ms                                                                  |
| Guest memory per instance                          | 209.6 MB (limit 256 MiB, no memory faults)                                                           |
| Process memory (RSS)                               | 683 MB after open; 901 MB with one session; 1,129 MB with three instances; 586 MB after idle release |

Every new session, and every session after its idle window, pays the instance start. Restoring the session itself
takes tens to hundreds of milliseconds.

On the same machine, `experiments/eve-host-boa/host/measure-cold.mjs` loads the S5 program in 7.6-8.4 s and this
program in 7.4-8.0 s (209.6 MB). That is within S5's 15 s budget and the host's 30 s `maxInitMs`. On Node v22 both
take about 14 s.

## Applications and acting identity

Several applications connect to the one organizational eve through AppBoundry's connections@1. An application
contributes conversations and capabilities; it does not own eve, its identity, its sessions or its authority.

- **A connection** is a durable host record an operator creates: the application, the host principal it calls as,
  the capabilities it contributes, and the keys that sign its person assertions (`appboundry admin connections add`).
  It is `active`, `disconnected` or `revoked`; revoked is final. Connecting grants no authority by itself.
- **Each delivery** is checked by the host before the guest runs: the caller must match an active connection, the
  lane must be that application's, and `assertion` (an ES256 JWT, `iss` the application's issuer, `aud` the agent,
  short-lived, each `jti` used once) must verify. The guest sees the connection and the verified person, never the
  assertion.
- **Each capability call** must be one the caller's connection contributes, and AuthBoundry must allow it for that
  person (`POST /_authboundry/authorize/check`, `on_behalf_of`), at the time of the call. A refusal reaches the model
  as the call's error; nothing reaches the provider. The ledger records the connection, the person, and
  AuthBoundry's `decisionId` and `delegationId`; the provider receives the person and the delegation as AppPort's
  invocation context.
- **The deployment binds AuthBoundry**: `appboundry run --authority authority.json`, with the credentials read from
  environment variables. Without a binding every person-acting call is refused.

`test/connections.test.mjs` runs `meetings` (contributing `repo.changes.get`) and `review` (`repo.changes.publish`)
against one host process and one AuthBoundry, and checks:

| #    | Requirement                                                       | Evidence                                                                                                                       |
| ---- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1-4  | two applications, one eve, distinct applications and callers      | both connections active; the ledger shows `org-eve` acting for alice (meetings) and bob (review)                               |
| 5    | one application cannot act as another                             | another lane: `SESSION_OUTSIDE_CONNECTION`; another's signature: `UNAUTHORIZED`; an `application` argument: `INVALID_ARGUMENT` |
| 6-7  | disconnect one, the other works; reconnect keeps eve and sessions | `CONNECTION_DISCONNECTED`, review continues, meetings returns to the same session                                              |
| 8    | context isolation                                                 | the same conversation name under each application is two sessions; no text crosses                                             |
| 9-11 | authority from AuthBoundry, unauthorized and revoked refused      | `DELEGATION_DENIED` (`delegation_missing`, `delegation_revoked`); another application's capability: `CAPABILITY_NOT_CONNECTED` |
| 12   | evidence                                                          | connection, person, issuer and decision on every record; no assertion or credential                                            |
| 13   | idle release and restore                                          | the restored instance keeps the connection rules                                                                               |
| 14   | `SIGKILL` and restart                                             | connection states, the revocation and the sessions survive                                                                     |
| 15   | uncertain outcomes                                                | reported as "may or may not have taken effect", sent to the provider once                                                      |

Not covered: eve's HTTP channels (`sessionAccess`) are not on this path; the applications' own signing (S9) is
simulated by the test with the same key format; AuthBoundry is a local instance, not a deployed one.

## Deploying one organizational eve

These are the steps the production acceptance below runs.

1. Build and verify the artifact, then derive the FeltDB contract it needs:

   ```sh
   node packages/eve-appboundry/src/cli.mjs build <app> --out org-eve.app
   appboundry artifact verify org-eve.app
   appboundry artifact contract org-eve.app --out contract.json
   ```

2. Provision the Managed FeltDB environment with FeltDB's CLI: `feltdb init-managed --contract contract.json
   --runtime-scopes minimal`. It promotes the contract to `production` and issues a least-privilege data key.
3. Write the bindings. The model, capabilities and AuthBoundry each get a JSON file, with `credentialEnv`,
   `checkCredentialEnv` and `agentCredentialEnv` naming environment variables, so no credential is in a file.
4. Run it under a supervisor that restarts it:

   ```sh
   FELTDB_URL=… FELTDB_APPLICATION_ID=… FELTDB_ENVIRONMENT=production FELTDB_TOKEN=… \
     appboundry run org-eve.app --state <installation> --feltdb managed --environment production \
       --model model.json --capabilities capabilities.json --authority authority.json
   ```

5. Connect each application and issue its session:

   ```sh
   appboundry admin bootstrap --state <installation> --operator <id>
   appboundry admin users add app.<application> --role member --type service --state <installation>
   appboundry admin connections add <application> --principal app.<application> \
     --capability <name> … --issuer <iss> --public-key <key.pem> --state <installation>
   appboundry admin sessions issue --user app.<application> --state <installation>
   ```

6. The application then calls `POST /api/action/eve:deliver` and `eve:cancel` with that session and a signed
   assertion for its person.

`appboundry admin connections disconnect | reconnect | revoke <application>` changes a connection at once.
`appboundry admin status` shows the lanes that owe work and the capability calls with an unknown outcome.

## The agent's definition

Three things that change independently are kept apart:

| What                     | Identified by                                       | Owned by                                 | Changes when                                                   |
| ------------------------ | --------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------- |
| The agent (its identity) | `application.id` and the installation's incarnation | AppBoundry's state                       | never; a new incarnation is a new agent                        |
| Its definition           | `sha256:<hex>`, over the definition document        | the author; recorded by the installation | its instructions, tools, subagents, model or `requires` change |
| Its implementation       | the module's `sha256`                               | the producer                             | anything in the program changes: tool code, eve, the engine    |

The producer derives the definition from eve's compiled agent and `appboundry.json`:

- the application;
- the root agent's and each subagent's instructions, model reference, and skills (name and description);
- each tool's name, description, schemas and approval;
- the required capabilities.

It names no eve version and no build path, and leaves out tool code. A change to a tool's code makes a new
implementation of the same definition; a change to an instruction makes a new definition. The build report carries
both the document and its revision (`definition`).

The definition still ships inside the artifact. Changing it means building and deploying an artifact, which takes the
operator's deployment authority and AppBoundry's verification of the module.

**What the installation records.** The first delivery that an instance serves records the definition in
`eve_definitions` if it differs from the last one recorded. The record holds:

- `seq` and `revision`;
- `previous`, the revision before it;
- `servedFrom`, the time of that first delivery;
- the whole document;
- `implementation` (the producer and the engine's sha256).

A rollback is a record of its own. A delivery the installation cannot record a definition for is refused
(`DEFINITION_UNRECORDED`), so no work runs under an unrecorded definition.

The agent's evidence cites the definition:

- every `eve:deliver` and `eve:answer` result carries `definition`;
- a claim the agent infers records it in `provenance.definition`.

The ledgers AppBoundry keeps (`_appboundry_outbound`, `_appboundry_model_calls`) carry no revision, but each record's
time falls in exactly one definition's interval: from its `servedFrom` to the next record's.

**`eve:definition`** (a query that needs `eve.inspect`, which the `auditor` role holds; connected applications do not
hold it) answers what the agent is told to do:

- the revision it serves now;
- the document of any revision this installation served (`{ revision }`);
- the last 100 changes.

The definition grants nothing. A capability that a new definition requires still needs:

- a deployment binding;
- the operator's grant;
- a connection that contributes it;
- the person's delegation in AuthBoundry.

A new definition also keeps every revocation. The model reference is a preference; the deployment's `model@1` binding
chooses the model, so swapping the binding changes neither the definition nor the identity.

`test/definition.test.mjs` exercises all of this in real host processes:

- one installation serves a definition, a new definition, a new implementation of it, a rollback, a swapped model and
  provider, and a definition that requires a new capability;
- across all of it, the conversation, identity, authority and knowledge continue.

## Organizational knowledge

The organizational eve keeps what the organization knows as claims: durable records in its own collections, shared by
every connected application and independent of any conversation. A conversation message is something a person said in
one application's conversation. A claim is a statement about the organization, with where it came from and whether
anyone with authority stands behind it.

### Claims

A claim says that a **subject** (`<type>:<key>`, for example `project:atlas`) has an **attribute** (`owner`) with a
**value**: JSON, or another subject (`person:alice`). Each claim keeps:

- **its basis**, how it was established:
  - `observed`: an application saw it in its system;
  - `asserted`: a person said it;
  - `inferred`: eve concluded it, and only eve records an inference.
- **its provenance**:
  - the connected application and the verified person it came from;
  - for an inference, the conversation;
  - its source (`kind`, `ref`, `note`).
- **its confirmation**, empty until a person with authority confirms it. Only a confirmed claim is established.
- **its status**:
  - `active`;
  - `disputed`: still visible;
  - `superseded`: by the claim that replaced it;
  - `retracted`: by its contributor.
- **its times**:
  - `validFrom` and `validTo`: when it was true;
  - `recordedAt`: when eve learned it;
  - `changedAt`: its last change;
  - `supersededAt`: when it stopped being current.
- **its cardinality**: `one` means a subject has one value for the attribute, `many` allows several.

Every change is an event in `knowledge_events`: recorded, confirmed, disputed, superseded, retracted, resolved, or a
conflict found when it was recorded. Nothing is overwritten: a superseded claim keeps its value and points to the claim
that replaced it.

**Disagreement is kept.** Two current claims of cardinality `one` with different values are a conflict. Both stay
current until a person with authority resolves it: one claim is kept and confirmed, and the others are superseded by it.

### Operations

Connected applications call these as AppBoundry connected actions (`connection: { actor: "assertion", requires }`), for
a verified person:

| Function                | Requires               | What it does                                                                                                                  |
| ----------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `knowledge:record`      | `knowledge.contribute` | records an observed or asserted claim; returns it and the current claims it conflicts with                                    |
| `knowledge:dispute`     | `knowledge.contribute` | marks an active claim disputed, with a reason                                                                                 |
| `knowledge:retract`     | `knowledge.contribute` | retracts a claim; only its contributor may                                                                                    |
| `knowledge:confirm`     | `knowledge.confirm`    | confirms a current claim; an inference only with `acceptInference: true`                                                      |
| `knowledge:supersede`   | `knowledge.confirm`    | replaces a current claim with a new, confirmed value                                                                          |
| `knowledge:resolve`     | `knowledge.confirm`    | keeps one claim of a conflict, confirmed, and supersedes the others                                                           |
| `knowledge:claims`      | `knowledge.read`       | lists claims by subject, attribute, referenced subject, application, person, basis or status; `current: true`, or `at` a time |
| `knowledge:history`     | `knowledge.read`       | a claim, its events, and the current claims that disagree with it                                                             |
| `knowledge:context`     | `knowledge.read`       | the bounded projection below                                                                                                  |
| `knowledge:revalidate`  | `knowledge.confirm`    | assesses which current claims came from an application that needs revalidation                                                |
| `knowledge:acknowledge` | `knowledge.contribute` | acknowledges an assessment, or asks for more evidence                                                                         |
| `knowledge:decide`      | `knowledge.confirm`    | confirms, rejects or resolves an assessment                                                                                   |
| `knowledge:assessments` | `knowledge.read`       | lists assessments by subject and status                                                                                       |
| `knowledge:assessment`  | `knowledge.read`       | an assessment and its whole history                                                                                           |
| `knowledge:changes`     | `knowledge.read`       | the open changes touching some subjects, as a conversation is told of them                                                    |

**Authority is AuthBoundry's and the operator's, never the model's.** A required capability must be one the calling
application's connection contributes, and AuthBoundry must allow it for that person when the call is made. These are
the same two checks as a capability call. A connected application therefore gains no authority by being connected.

Each change is one internal mutation (`knowledge:apply`), so it applies atomically. A change refused because a
concurrent change altered what it read (`CONFLICT`, nothing written) is run again on the new state, up to four times. Changes to one claim are
version-checked: of two concurrent changes, one applies and the other is refused or applied after it, never lost. A
`key` makes a call idempotent. Reads are bounded: at most 100 results from 500 scanned records.

### What the model may do

- **A tool may call `knowledge.propose`** through the capability endpoint. The claim is recorded as `inferred`, by eve,
  with the conversation's application and person, and stays unconfirmed until a person confirms it.
- **A tool may call `knowledge.context`** for the projection.
- **The model changes nothing directly.** It cannot propose, accept or fulfil a commitment.

### The projection

`knowledge:context` takes up to 20 subjects and returns at most 50 current facts and 4,000 characters of text:

- each fact carries its claim id and a label: established, unconfirmed (with its basis), inferred, or disputed;
- conflicts are listed;
- superseded, retracted and expired claims are left out;
- a stored record that cannot be read is reported, not projected.

The claims stay authoritative; the projection is computed from them each time.

### Changes and their impact

A claim is a statement. A **change** is what a new statement does to what was known before. Every change is
classified and recorded as a `change` event on the claim, with the previous claim, the new claim, and the effective and
observed times. When it matters, it is also assessed. All of this happens in the same transaction as the change itself.

| Change            | When                                                                         | Assessed |
| ----------------- | ---------------------------------------------------------------------------- | -------- |
| `observation`     | a first value: nothing current disagrees                                     | no       |
| `corroboration`   | the same value is reported again: no new claim, an event on the existing one | no       |
| `proposed-change` | a new value disagrees with current claims; nothing is established by it      | yes      |
| `change`          | an authority supersedes a claim                                              | yes      |
| `correction`      | a contributor supersedes their own claim                                     | yes      |
| `retraction`      | a contributor retracts their claim                                           | yes      |
| `resolution`      | an authority keeps one of disagreeing claims                                 | yes      |
| `confirmation`    | an authority confirms a claim                                                | no       |

An **impact assessment** (`knowledge_assessments`) is a durable explanation of what eve concluded at that time. It
records:

- **The trigger:** what changed, the previous and the new claim, who reported it, and whether each is confirmed.
- **The affected subjects:** every subject within two relationships of the changed one, at most 25.
  - Each comes with the path of claims that connects it.
  - A subject is marked `direct` only when every claim on its path is confirmed and none is an inference.
- **Findings** from five deterministic rules:
  - **Ownership:** for `owner`, `responsible` and `assignee`.
    - The change of holder.
    - Responsibilities linked to the subject that still name the previous holder.
    - A subject left with no holder.
  - **Commitment:** for `commitment:*` subjects and the attributes `due`, `delivery`, `date` and `deadline`.
    - The date's previous and new values.
    - The commitment's project, customer and owner.
    - The other commitments of the same project or customer.
  - **Conflict:** new evidence that disagrees with a confirmed claim. Both stay, and recency chooses nothing.
  - **Missing knowledge:** a relationship the rules need that is not recorded, or is recorded but not confirmed.
    Nothing is invented to complete the analysis.
  - **Authority:** `knowledge:revalidate` lists the current claims an application contributed or confirmed as needing
    revalidation, for example after it was revoked. Nothing is invalidated.
- **The evidence:** the claims involved, with their basis and provenance.
- **Proposals**, such as reassigning a responsibility or confirming the change. Each names the capability it needs and
  carries `executed: false`. eve executes none of them.

An assessment's findings are never rewritten. A new assessment of the same subject and attribute supersedes an open
one, and both are kept. An assessment's status is `open`, `reviewed`, `resolved` or `superseded`.

**Review keeps acknowledging apart from deciding.**

- `knowledge:acknowledge` (`knowledge.contribute`) records that a person saw the assessment, or asks for more
  evidence. It approves nothing.
- `knowledge:decide` (`knowledge.confirm`) is the authority's decision, with a reason:
  - `confirm` establishes the changed claim and supersedes what disagrees;
  - `reject` closes the assessment and leaves the claims as they are;
  - `resolve` keeps a named claim.

Every review is an event with the verified person and application. `knowledge:assessment` shows the assessment with
its whole history. The model cannot decide: it has no route to these actions.

**eve hears of changes only when a conversation asks.** `eve:deliver` takes an optional `subjects` list. When the
person may read knowledge (AppBoundry's `authority.check`), the turn's message starts with a delimited block.

- The block lists at most five open assessments touching those subjects, within 2,000 characters.
- Each shows its status, findings and unknowns, and its proposals, marked "proposed, not done".
- Without `subjects`, or for a person without `knowledge.read`, nothing is added.
- The block is stored in the conversation like the rest of the message, but the conversation itself never becomes
  knowledge.
- A tool may also ask through `knowledge.changes`, and applications through `knowledge:changes`.

### Commitments and accountability

A **commitment** is what the organization has promised: an outcome, made to a beneficiary, owned by a person, due by a
date or under conditions, with evidence of how it came about and whether it was kept. It is not a task, a goal or a
calendar entry. eve keeps no separate store for it: a commitment is the subject `commitment:<key>`, and everything
about it is a claim with its basis, provenance, confirmation and history.

| Attribute                                   | What it says                                                                 |
| ------------------------------------------- | ---------------------------------------------------------------------------- |
| `lifecycle`                                 | `proposed`, `accepted`, `fulfilled`, `breached`, `cancelled` or `superseded` |
| `outcome`                                   | what is promised                                                             |
| `customer` or `beneficiary`                 | whom it is promised to                                                       |
| `project`, `participant`                    | what it belongs to, and who else takes part                                  |
| `owner`                                     | the person responsible                                                       |
| `owner-acknowledged`                        | the owner, signed in as themselves, acknowledged it                          |
| `due`, `target`                             | a confirmed due date, or only an aim                                         |
| `condition`, `depends-on`, `blocked`        | what must hold, the commitments it needs, what blocks it                     |
| `evidence`, `fulfilled-by`, `superseded-by` | what was observed, the evidence it was fulfilled on, its replacement         |

`lifecycle`, `fulfilled-by`, `superseded-by` and `owner-acknowledged` change only through the commitment actions;
`knowledge:record`, `confirm`, `supersede`, `dispute`, `retract` and `resolve` refuse them. Every other attribute is an
ordinary claim, and a change to it is classified and assessed as any other.

**What eve keeps apart:**

- **A proposal is not a commitment.** A proposed commitment establishes nothing, has no owner and no due date until a
  person with `knowledge.confirm` accepts it. A commitment extracted from a conversation or a document is proposed as
  `inferred`, and is accepted only with `acceptInference: true`.
- **An assignment is not its acknowledgement.** `commitment:assign` records who is responsible.
  `commitment:acknowledge` records that the owner, signed in with the account confirmed for that person
  (`person:<key> account <actor id>`), accepted it.
- **A target is not a due date.** Only a confirmed `due` is used to decide that a commitment is late.
- **Evidence is not fulfillment.** `commitment:evidence` records what an application or a person observed, such as a
  deployment that succeeded. A commitment is fulfilled only when an authority names the observed evidence that shows
  the promised outcome.
- **A recommendation is not an action.** Every recommended action carries `executed: false`.

**Lifecycle and health are different things.** The lifecycle is recorded; health is derived from the claims at a
moment and never stored in place of them.

| Health      | When                                                                                                                                               |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `overdue`   | accepted, its confirmed due date has passed, and it is not fulfilled                                                                               |
| `blocked`   | it is blocked, or a commitment it depends on is blocked, breached or cancelled (three levels)                                                      |
| `at-risk`   | it has no confirmed owner; a dependency is overdue, at risk or not accepted; or it is due within 7 days with unresolved conditions or dependencies |
| `on-track`  | it has a confirmed owner and a confirmed due date, and none of the above                                                                           |
| `fulfilled` | it was fulfilled; a dispute of the fulfillment or its evidence is reported beside it                                                               |
| `unknown`   | it is proposed, or there is no confirmed due date, and nothing above applies                                                                       |

Each health comes with its time and its reasons: the claims behind each reason and, for a dependency, the path of
commitments. Each reason leads to recommendations that name the commitment, the condition, the action, its target,
the capability it needs and whose authority that is, and the evidence. `commitment:review` records the current health
as an assessment (`trigger.kind` `health-review`) that supersedes the previous one; a fulfillment records one too. The
overdue assessment is therefore kept after the commitment is fulfilled.

| Function                 | Requires               | What it does                                                                                                                            |
| ------------------------ | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `commitment:propose`     | `knowledge.contribute` | proposes a commitment and its terms                                                                                                     |
| `commitment:accept`      | `knowledge.confirm`    | accepts a proposed commitment and confirms its terms, except a target                                                                   |
| `commitment:assign`      | `knowledge.confirm`    | assigns or reassigns the owner, with a reason; the previous owner is kept                                                               |
| `commitment:release`     | `knowledge.contribute` | reports that the owner is no longer responsible: the ownership ends (`validTo`) and is kept                                             |
| `commitment:acknowledge` | `knowledge.contribute` | the owner acknowledges the assignment                                                                                                   |
| `commitment:amend`       | `knowledge.confirm`    | changes the outcome, project, customer, beneficiary, due date or target, with a reason                                                  |
| `commitment:depend`      | `knowledge.contribute` | records a dependency on another commitment                                                                                              |
| `commitment:block`       | `knowledge.contribute` | records what blocks it, as observed                                                                                                     |
| `commitment:evidence`    | `knowledge.contribute` | records observed evidence; it fulfils nothing                                                                                           |
| `commitment:fulfill`     | `knowledge.confirm`    | fulfils it on a named evidence claim, with a reason                                                                                     |
| `commitment:close`       | `knowledge.confirm`    | records it breached, cancelled, or superseded by another commitment                                                                     |
| `commitment:review`      | `knowledge.contribute` | records its current health and recommendations as an assessment                                                                         |
| `commitment:list`        | `knowledge.read`       | commitments by owner, project, beneficiary, lifecycle or health; unowned, awaiting confirmation, awaiting review, or recently fulfilled |
| `commitment:get`         | `knowledge.read`       | one commitment: its terms, lifecycle, health, every claim and event, and its assessments                                                |

**Changes reach commitments through K2.** Lifecycle, ownership, date, dependency and block changes are assessed like
any change. The ownership rule finds the commitments a previous owner still holds and a commitment left without an
owner. The commitment rule records a moved date with the commitment's project, customer and owner. Traversal follows
`depends-on`, `project`, `customer` and `owner` in both directions, so a change to a prerequisite, a customer or a
project lists the commitments it reaches, with the path. Nothing is amended for them. `knowledge:revalidate` lists the
commitment claims and evidence a revoked application contributed; the commitment stays as it is.

**A conversation hears of commitments only when it asks.** When `eve:deliver` names `subjects` and the person may read
knowledge, the turn's message carries a second delimited block. It lists at most five commitments that are, or are
linked to, those subjects, within 2,000 characters. Each line shows the lifecycle (a proposal is marked "not a
commitment yet"), the health, the owner and due date, the reasons with their claim ids, and the lifecycle claim.

**Accountability reads never expose a conversation.** A claim keeps its conversation id as provenance; no message is
read to answer `commitment:list` or `commitment:get`. Whoever has `knowledge.read`, through any connected application,
sees every commitment: authority is per capability, not per subject. The person who mentions a commitment does not
become its owner; only `owner` claims, confirmed, do.

Everything here is deterministic. No model reads evidence, dates or fulfillment.

### Not in this version

- **A trigger for changes outside knowledge.** Revoking a connection does not start a revalidation by itself; an
  authority calls `knowledge:revalidate`. There is no background process and no notification.
- **Execution of proposals.** A proposed action is recorded, never performed.
- **Model-assisted interpretation.** Every assessment is `deterministic`; no model reads evidence or explains impact.
- **Change context without `subjects`.** A turn hears of changes only for the subjects its delivery names.
- **Context in every turn.** eve's turns receive knowledge only for the subjects a delivery names, and the K1
  projection only when a tool or an application asks for it.
- **Retrieval and ingestion.** There is no semantic search, embeddings, bulk import, or extraction from documents or
  conversations.
- **Finer authority.** Authority is per capability, not per subject: whoever may confirm, may confirm any claim.
- **Retention.** Claims and events are kept without limit.
- **Commitments found by a model.** No model extracts commitments; an application proposes an extracted one as
  `inferred`, and nobody's words become a commitment. A tool has no route to the commitment actions.
- **Health over time without a call.** Health is computed when it is read; an overdue commitment is recorded as
  such only when someone calls `commitment:review`. No reminder or notification is sent.
- **Conditions as checks.** A condition is text that stays unresolved until its claim is retracted or superseded.
- **Acting on recommendations.** Reassigning, requesting evidence or updating a connected system is recommended, never
  done; an action is complete only when the capability execution that performs it settles.

## Production acceptance on Managed FeltDB

`test/acceptance.test.mjs` runs one organizational eve the supported way and checks that it stays one coherent,
isolated, recoverable agent under shared use. It needs `FELTDB_REPO`, a rkendel1/flow_db checkout with
`feltdb-server` built, as well as the engine and the AppBoundry checkout.

The deployment:

- **Storage**: a Managed FeltDB environment, an auth-on `feltdb-server` provisioned with FeltDB's CLI from the contract
  that `appboundry artifact contract` derives from the artifact.
- **Runtime**: `appboundry run --feltdb managed --environment production`, with the model, capability and AuthBoundry
  bindings in files and every credential (the FeltDB data key, the model key, the capability and authority
  credentials) in environment variables.
- **Operation**: `appboundry admin` bootstraps an operator, adds the applications' service users and connections, and
  issues their sessions.
- **Applications**: `meetings`, `planner` and `notes` call `POST /api/action/eve:deliver` and `eve:cancel` over HTTP,
  with signed person assertions. `meetings` and `planner` contribute `repo.changes.get`; `notes` contributes nothing.
  Alice and Paula hold AuthBoundry grants; Victor holds none.
- **Restarts**: as a supervisor would. A runtime refused while a killed one's lease runs (`STATE_LOCKED`) is started
  again.

The tests run in order on the one deployment:

| Test                   | What it shows                                                                                                                                                                                                                                                                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| one organizational eve | three connections, one `org-eve`; conversations continue in their sessions; the ledger shows `org-eve` acting for the planner's person                                                                                                                                                                                                          |
| isolation              | another application's lane, another application's signature, a replayed assertion and an unauthenticated call are refused; a person without a grant and an application without the capability reach no provider; nothing leaks between conversations; a revoked connection is refused                                                           |
| concurrency            | five conversations of two applications and three people at once, six children; each parent gets exactly its own children's results, each exactly once                                                                                                                                                                                           |
| `SIGKILL` mid-work     | a parent with a held child model call and a hanging capability call, and a second application's parent with a held child, killed; after the restart every conversation completes, each child's task is delivered and settles once, completed work is not repeated, and the uncertain capability call is recorded `unknown` and never sent again |
| cancellation           | a parent's model call, a queued delivery, a child's capability call, a parent waiting on one finished and one running child, a race with completion, a host death after the cancellation's intent is stored and one between the interruption and the settlement; other applications keep working; cancelled children are never resumed          |
| continuity             | after a planned restart the same `org-eve` serves both applications, history is kept and extended, a cancelled conversation can be used again, the revocation holds, and no credential appears in any output, file, status or backup                                                                                                            |

The evidence is the operator's own: `appboundry admin status` and `appboundry admin export`. Nothing reads the
environment behind the host.

### Measured

Measured in one run on a 4 vCPU Xeon @ 2.10 GHz with Node v26.13.1. The model and the capability provider are local
test servers, so these numbers measure the host, the guest and Managed FeltDB on loopback, not model latency or
production cost.

| What                                                                 | Measured                                                                                                                                         |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Provision the managed environment (contract, `init-managed`)         | 1.9 s                                                                                                                                            |
| Cold start to serving (`appboundry run`)                             | 12.2 s                                                                                                                                           |
| First delivery, a new conversation with one child                    | 13.9 s, mostly instance starts of about 9.5 s                                                                                                    |
| Warm delivery                                                        | 1.2 s                                                                                                                                            |
| Five conversations and six children at once                          | 26.9 s wall                                                                                                                                      |
| `SIGKILL` to serving again (the dead runtime's lease runs out first) | 36.1 s                                                                                                                                           |
| `SIGKILL` to every conversation recovered                            | 53.1 s                                                                                                                                           |
| Planned restart to serving                                           | 10.6 s                                                                                                                                           |
| Restoring a conversation of two sessions on a new instance           | 1.0 s                                                                                                                                            |
| Cancelling: the running work stops                                   | 138-184 ms (model call, capability call, waiting on children)                                                                                    |
| Cancelling: the cancel function has settled the lane                 | 10.3-12.6 s, mostly the new instance's start                                                                                                     |
| Runtime memory (RSS)                                                 | 690 MB after concurrent work (peak 1,489 MB), 875 MB busy, 422 MB after the lanes are released                                                   |
| Instances after release                                              | 1 (the host's warm instance); 3 lane instances started and released                                                                              |
| Stored after the whole battery (export)                              | 798 KB: transcripts 403 KB in 656 lines, sessions 335 KB in 39 records, model-call ledger 38 KB in 82 records, outbound ledger 5 KB in 4 records |

Every new conversation, and every conversation after its idle window, pays an instance start. A cancellation that
arrives while the conversation's instance is still starting stops it when the start ends, and no guest code runs
before then.

## What remains

Ranked by what they risk for the service:

1. **Unbounded growth.** Transcripts, session records, the model-call ledger, the outbound ledger and the used
   assertion ids (one per delivery, kept past their expiry) have no retention; the battery stored about 800 KB for
   some thirty conversations. A long-running deployment needs a
   retention or archive policy before its storage is sized.
2. **One runtime, and up to 30 s of lease after a crash.** Managed FeltDB serves one AppBoundry runtime per
   environment. A runtime killed without stopping holds its lease for up to 30 s, and the supervisor must restart the
   replacement until it gets the lease; nothing fails over.
3. **Unknown outcomes need a person.** `admin status` counts capability calls with an unknown outcome, but there is no
   operator command to reconcile one with the provider.
4. **Instance starts dominate latency.** Every new conversation, every conversation after its idle window, and every
   cancellation's settlement waits for an instance start (about 9.5 s here). A cancellation that arrives during a
   start stops the work when the start ends.
5. **What was exercised locally only.** The Managed FeltDB authority is FeltDB's own `feltdb-server`, provisioned as
   the managed service is, on loopback; AuthBoundry is `@authboundry/local`; the model and the provider are test
   servers. Neither the hosted Managed FeltDB service nor a deployed AuthBoundry, nor any private-cloud, on-premises or
   model-residency configuration, has been tested.
6. **The FeltKit organizational client (S9)**: applications signing person assertions with their own keys (a JWKS by
   `kid`); connection keys are PEM public keys set by the operator, with no rotation or discovery.
7. **Per-connection model policy**: one model binding serves every connection.
8. **A published AppBoundry** serving the interfaces above, so eve's CI can verify and run the artifact, and a
   supported compile entry in eve (the producer imports `dist/src/compiler/compile-agent.js`, which `eve` does not
   export).
9. **The tools above** that need a sandbox, provider tools or the Workflow runtime.
