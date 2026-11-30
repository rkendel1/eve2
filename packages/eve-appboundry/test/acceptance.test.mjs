import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { artifactOf, cleanup, needsAppBoundry, scratch } from "./support.mjs";
import {
  bindings,
  closeServers,
  deliverArgs,
  gate,
  listen,
  organization,
  provider,
  until as waitUntil,
} from "./support/production.mjs";
import { answerOf, helperModel, ofType } from "./support/durable.mjs";
import {
  conversationIn,
  deployment as deploy,
  managedFeltDB,
  needsManagedFeltDB,
} from "./support/deployment.mjs";

const measured = {};
const measure = (name, value) => (measured[name] ??= []).push(value);
const since = (t) => Math.round(performance.now() - t);

const APPS = { meetings: ["repo.changes.get"], planner: ["repo.changes.get"], notes: [] };

describe(
  "the organizational eve as one production service on AppBoundry and Managed FeltDB",
  { skip: needsAppBoundry || needsManagedFeltDB, timeout: 5_400_000 },
  () => {
    let work;
    let org;
    let managed;
    let model;
    let repo;
    let d;
    const hang = new Set();
    const tokens = {};

    before(async () => {
      work = scratch("eve-acceptance-");
      const { path: artifact } = await artifactOf("child-agent");
      let t = performance.now();
      managed = await managedFeltDB(work, artifact);
      measure("provisionManagedEnvironmentMs", since(t));
      org = await organization(APPS);
      await org.grant("user:alice", ["repo.changes.get"]);
      await org.grant("user:paula", ["repo.changes.get"]);
      model = helperModel();
      repo = await provider({ hang });
      const bound = bindings({
        modelUrl: await listen(model.server),
        providerUrl: repo.url,
        capabilityTimeoutMs: 60_000,
      });
      d = deploy({
        work,
        artifact,
        managed,
        model: bound.modelBinding,
        capabilities: bound.capabilityBindings,
        authority: org.binding,
      });
      t = performance.now();
      await d.start();
      measure("coldStartToServingMs", since(t));
    });
    after(async () => {
      if (d?.runtime?.child.exitCode === null) await d.stop();
      console.log(`ACCEPTANCE MEASUREMENTS ${JSON.stringify(measured)}`);
      await org?.close();
      await managed?.close();
      await closeServers();
      cleanup();
    });

    const say = (application, person, conversation, message) =>
      d.call(
        tokens[application],
        "eve:deliver",
        deliverArgs(conversation, message, {
          application,
          assertion: org.assertion(application, person),
        }),
      );
    const ask = (application, person, conversation, helpers) =>
      say(
        application,
        person,
        conversation,
        helpers.length ? `Ask helpers: ${helpers.join(", ")}.` : "Hello.",
      );
    const cancel = (application, person, conversation) =>
      d.call(tokens[application], "eve:cancel", {
        session: `${application}.${conversation}`,
        conversation,
        assertion: org.assertion(application, person),
      });
    const value = (result) => {
      assert.equal(result.ok, true, JSON.stringify(result));
      return result.value;
    };
    const work_ = async () => (await d.status()).work;
    const until = async (check, ms) => {
      try {
        await waitUntil(check, ms);
      } catch {
        const owed = await work_().catch((error) => error.message);
        throw new Error(
          `timed out: children ${JSON.stringify([...model.childCalls])}, #13 sent ${requested(13)}, owed ${JSON.stringify(owed)}`,
        );
      }
    };
    const settledWork = () =>
      until(async () => {
        const owed = await work_();
        return owed.agentLanes.open === 0 && owed.outbound.sending === 0;
      }, 180_000);
    const requested = (number) => repo.received.filter((r) => r.input.number === number).length;
    const childCalls = (name) => model.childCalls.get(name) ?? 0;

    function assertExactlyOnce(stored, helpers) {
      assert.ok(stored.parent, "the conversation is stored");
      const calls = ofType(stored.parent.facts, "call.requested").filter(
        (f) => f.data.capability?.kind === "agent",
      );
      assert.equal(calls.length, helpers.length, "one call per helper");
      for (const call of calls) {
        const id = call.data.callId;
        assert.equal(
          ofType(stored.parent.facts, "call.settled").filter((f) => f.data.callId === id).length,
          1,
          `${id} settles once`,
        );
      }
      assert.equal(stored.children.length, helpers.length, "one child session per helper");
      for (const child of stored.children) {
        assert.equal(
          ofType(child.facts, "delivery.admitted").filter((f) =>
            f.data.deliveryId.startsWith("agent-session:"),
          ).length,
          1,
          "each child receives its task once",
        );
        assert.equal(
          ofType(child.facts, "turn.settled").length,
          1,
          "each child's turn settles once",
        );
      }
    }
    function assertCancelled(stored, lane, backup, running = []) {
      assert.ok(
        stored.parent,
        `${lane} is stored (lanes: ${[...new Set(backup.records("_appboundry_agent_sessions").map((doc) => doc.lane))].join(", ")})`,
      );
      const outcomes = ofType(stored.parent.facts, "turn.settled").map((f) => f.data.outcome);
      assert.equal(outcomes.at(-1), "cancelled", JSON.stringify(outcomes));
      for (const child of stored.children)
        assert.equal(ofType(child.facts, "turn.settled").length, 1, "each child's turn ends once");
      const settled = Object.fromEntries(
        ofType(stored.parent.facts, "call.settled").map((f) => [f.data.callId, f.data.outcome]),
      );
      for (const name of running)
        assert.equal(
          settled[`call_${name}`],
          "interrupted",
          `${lane}: ${name}, running at the cancellation, is interrupted (${JSON.stringify(settled)})`,
        );
    }

    it("serves three connected applications and their people as one organizational eve", async () => {
      await d.admin("bootstrap", "--operator", "ops");
      for (const [application, capabilities] of Object.entries(APPS)) {
        await d.admin(
          "users",
          "add",
          `app.${application}`,
          "--role",
          "member",
          "--type",
          "service",
        );
        const key = join(work, `${application}.pem`);
        writeFileSync(key, org.publicKey(application));
        await d.admin(
          "connections",
          "add",
          application,
          "--principal",
          `app.${application}`,
          ...capabilities.flatMap((c) => ["--capability", c]),
          "--issuer",
          `feltkit:${application}`,
          "--public-key",
          key,
        );
        tokens[application] = (
          await d.admin("sessions", "issue", "--user", `app.${application}`)
        ).token;
      }
      const connections = await d.admin("connections", "list");
      assert.deepEqual(
        connections.map((c) => [c.application, c.scope, c.status, c.capabilities]).sort(),
        [
          ["meetings", "org-eve", "active", ["repo.changes.get"]],
          ["notes", "org-eve", "active", []],
          ["planner", "org-eve", "active", ["repo.changes.get"]],
        ],
      );
      let t = performance.now();
      const first = value(await ask("meetings", "user:alice", "weekly", ["bob"]));
      measure("firstDeliveryColdMs", since(t));
      assert.equal(first.status, "completed");
      assert.match(first.reply, /Bob ships Friday/);
      t = performance.now();
      const warm = value(await ask("meetings", "user:alice", "weekly", []));
      measure("warmDeliveryMs", since(t));
      assert.equal(warm.sessionId, first.sessionId, "the conversation continues in its session");
      const planned = value(await ask("planner", "user:paula", "release", ["dan"]));
      assert.match(planned.reply, /merged/);
      const ledger = (await d.export()).records("_appboundry_outbound");
      assert.deepEqual(
        ledger.map((r) => [
          r.consumer.applicationId,
          r.connection,
          r.actor.id,
          r.capability.name,
          r.state,
        ]),
        [["org-eve", "planner", "user:paula", "repo.changes.get", "succeeded"]],
        "the one organizational eve acted, for the planner's person",
      );
      assert.equal((await d.status()).application.id, "org-eve");
    });

    it("keeps applications, people and authority apart", async () => {
      const intruder = await d.call(
        tokens.planner,
        "eve:deliver",
        deliverArgs("weekly", "Paula reads the meetings conversation.", {
          application: "meetings",
          assertion: org.assertion("planner", "user:paula"),
        }),
      );
      assert.equal(intruder.ok, false, "an application cannot address another's conversation");
      const forged = await d.call(
        tokens.meetings,
        "eve:deliver",
        deliverArgs("weekly", "Paula speaks in meetings.", {
          application: "meetings",
          assertion: org.assertion("planner", "user:alice"),
        }),
      );
      assert.equal(forged.ok, false, "a person's assertion is the connected application's own");
      const assertion = org.assertion("meetings", "user:alice");
      value(
        await d.call(
          tokens.meetings,
          "eve:deliver",
          deliverArgs("replay", "Hello.", { application: "meetings", assertion }),
        ),
      );
      const replayed = await d.call(
        tokens.meetings,
        "eve:deliver",
        deliverArgs("replay", "Hello.", { application: "meetings", assertion }),
      );
      assert.equal(replayed.ok, false, "an assertion is used once");
      const anonymous = await d.call(
        "not-a-session",
        "eve:deliver",
        deliverArgs("weekly", "Hello.", { application: "meetings" }),
      );
      assert.equal(anonymous.status, 401);

      const before = requested(7) + requested(13);
      const victor = value(await ask("meetings", "user:victor", "victor", ["dan"]));
      assert.equal(
        victor.status,
        "completed",
        "a refused capability fails the child's call, not the conversation",
      );
      const notes = value(await ask("notes", "user:alice", "notes", ["dan"]));
      assert.equal(notes.status, "completed");
      assert.equal(
        requested(7) + requested(13),
        before,
        "no capability call left for a person without authority or an application without the capability",
      );
      assert.doesNotMatch(
        `${victor.reply} ${notes.reply}`,
        /Friday/,
        "no other conversation's results leak",
      );
      const ledger = (await d.export()).records("_appboundry_outbound");
      assert.equal(
        ledger.filter((r) => r.state === "succeeded").length,
        1,
        "only the planner's call ever succeeded",
      );

      await d.admin("connections", "revoke", "notes");
      const revoked = await ask("notes", "user:alice", "notes", []);
      assert.equal(revoked.ok, false, "a revoked application cannot act");
    });

    it("runs concurrent work for several people and applications without mixing it", async () => {
      const t = performance.now();
      const results = await Promise.all([
        ask("meetings", "user:alice", "standup", ["bob", "carol"]),
        ask("planner", "user:paula", "roadmap", ["erin", "frank"]),
        ask("meetings", "user:alice", "chat", []),
        ask("planner", "user:paula", "review", ["dan"]),
        ask("meetings", "user:victor", "victor-2", ["dan"]),
      ]);
      measure("fiveConcurrentConversationsSixChildrenMs", since(t));
      const [standup, roadmap, chat, review, victor] = results.map(value);
      assert.ok(
        standup.reply.includes(answerOf("bob")) && standup.reply.includes(answerOf("carol")),
        standup.reply,
      );
      assert.match(roadmap.reply, /Erin ships Wednesday/);
      assert.match(roadmap.reply, /Frank ships Thursday/);
      assert.doesNotMatch(standup.reply, /Erin|Frank/);
      assert.doesNotMatch(roadmap.reply, /Bob|Carol/);
      assert.equal(chat.status, "completed");
      assert.match(review.reply, /merged/);
      assert.equal(victor.status, "completed");
      const backup = await d.export();
      assertExactlyOnce(conversationIn(backup, "meetings.standup"), ["bob", "carol"]);
      assertExactlyOnce(conversationIn(backup, "planner.roadmap"), ["erin", "frank"]);
      measure("memoryAfterConcurrencyMiB", d.memory());
    });

    it("recovers every conversation after the host is killed mid-work, repeating nothing and resending no uncertain effect", async () => {
      hang.add(13);
      model.childGates.set("bob", gate());
      model.childGates.set("erin", gate());
      const done = value(await ask("planner", "user:paula", "done-before", []));
      const doneRequests = model.requests.length;
      const sent13 = requested(13);
      const before = { bob: childCalls("bob"), erin: childCalls("erin") };
      void ask("meetings", "user:alice", "crash", ["bob", "dan"]).catch(() => undefined);
      void ask("planner", "user:paula", "crash", ["erin"]).catch(() => undefined);
      await until(
        () =>
          childCalls("bob") > before.bob &&
          childCalls("erin") > before.erin &&
          requested(13) === sent13 + 1,
        120_000,
      );
      assert.deepEqual((await work_()).agentLanes, { open: 2, cancelling: 0, failed: 0 });
      measure("memoryBusyMiB", d.memory());
      const bobCalls = childCalls("bob");
      const killed = await d.kill();
      assert.equal(killed.signal, "SIGKILL");
      for (const name of ["bob", "erin"]) model.childGates.get(name).open();
      model.childGates.clear();
      const t = performance.now();
      await d.start();
      measure("restartToServingMs", since(t));
      await settledWork();
      measure("restartToRecoveredMs", since(t));

      const backup = await d.export();
      const crash = conversationIn(backup, "meetings.crash");
      assertExactlyOnce(crash, ["bob", "dan"]);
      assert.equal(ofType(crash.parent.facts, "turn.settled").at(-1).data.outcome, "completed");
      assertExactlyOnce(conversationIn(backup, "planner.crash"), ["erin"]);
      assert.equal(requested(13), sent13 + 1, "the uncertain capability call is never resent");
      const uncertain = backup
        .records("_appboundry_outbound")
        .filter((r) => r.input?.value?.number === 13 || r.state === "unknown");
      assert.ok(
        uncertain.some((r) => r.state === "unknown"),
        JSON.stringify(uncertain.map((r) => r.state)),
      );
      assert.ok(childCalls("bob") >= bobCalls, "bob's work resumed");
      const previous = conversationIn(backup, "planner.done-before");
      assert.equal(
        ofType(previous.parent.facts, "turn.settled").length,
        1,
        "completed work is not repeated",
      );
      assert.ok(done.sessionId);
      assert.ok(model.requests.length > doneRequests);
      hang.delete(13);
    });

    it("cancels active and queued work out of band, through host deaths, and leaves other applications working", async () => {
      // An active model call: the parent's first model call is held.
      const held = gate();
      model.firstGates.push(held);
      const running = ask("meetings", "user:alice", "cancel-model", ["bob"]);
      await until(() => model.firstGates.length === 0, 60_000);
      const queued = ask("meetings", "user:alice", "cancel-model", []);
      await new Promise((r) => setTimeout(r, 300));
      let t = performance.now();
      const stoppedAt = running.then(() => performance.now());
      const cancelled = value(await cancel("meetings", "user:alice", "cancel-model"));
      measure("cancelModelCall", {
        interruptMs: Math.round((await stoppedAt) - t),
        settleMs: since(t),
      });
      assert.equal(cancelled.outcome, "cancelled");
      assert.equal((await running).error?.code, "CANCELLED");
      assert.equal((await queued).error?.code, "CANCELLED");
      held.open();

      // An active capability call, while another application keeps working.
      hang.add(13);
      const sent13 = requested(13);
      const capability = ask("planner", "user:paula", "cancel-capability", ["dan"]);
      await until(() => requested(13) === sent13 + 1, 60_000);
      const other = ask("meetings", "user:alice", "unaffected", ["carol"]);
      t = performance.now();
      const stopped = capability.then(() => performance.now());
      value(await cancel("planner", "user:paula", "cancel-capability"));
      measure("cancelCapabilityCall", {
        interruptMs: Math.round((await stopped) - t),
        settleMs: since(t),
      });
      assert.match(
        value(await other).reply,
        /Carol ships Monday/,
        "other applications' work goes on",
      );
      hang.delete(13);

      // A parent waiting on two children, one done and one running; then a race with completion.
      const frank = gate();
      model.childGates.set("frank", frank);
      const frankBefore = childCalls("frank");
      const waiting = ask("planner", "user:paula", "cancel-children", ["erin", "frank"]);
      await until(() => childCalls("frank") > frankBefore, 60_000);
      await new Promise((r) => setTimeout(r, 500));
      t = performance.now();
      const ended = waiting.then(() => performance.now());
      value(await cancel("planner", "user:paula", "cancel-children"));
      measure("cancelWaitingOnChildren", {
        interruptMs: Math.round((await ended) - t),
        settleMs: since(t),
      });
      const frankCalls = childCalls("frank");
      frank.open();
      model.childGates.delete("frank");
      const [raced, raceCancel] = await Promise.all([
        ask("meetings", "user:alice", "race", []),
        new Promise((r) => setTimeout(r, 50)).then(() => cancel("meetings", "user:alice", "race")),
      ]);
      assert.ok(raced.ok || raced.error?.code === "CANCELLED", JSON.stringify(raced));
      assert.equal(raceCancel.ok, true, JSON.stringify(raceCancel));

      // A host death after the cancellation's intent is stored, and one between interruption and settlement.
      const bob = gate();
      model.childGates.set("bob", bob);
      const bobBefore = childCalls("bob");
      void ask("meetings", "user:alice", "death-intent", ["bob"]).catch(() => undefined);
      await until(() => childCalls("bob") > bobBefore, 60_000);
      const bobCalls = childCalls("bob");
      void cancel("meetings", "user:alice", "death-intent").catch(() => undefined);
      await until(async () => (await work_()).agentLanes.cancelling >= 1, 30_000);
      await d.kill();
      const erin = gate();
      model.childGates.set("erin", erin);
      await d.start();
      await settledWork();
      const erinBefore = childCalls("erin");
      const midRun = ask("planner", "user:paula", "death-mid", ["erin"]);
      await until(() => childCalls("erin") > erinBefore, 60_000);
      const erinCalls = childCalls("erin");
      void cancel("planner", "user:paula", "death-mid").catch(() => undefined);
      assert.equal((await midRun).error?.code, "CANCELLED");
      await d.kill();
      bob.open();
      erin.open();
      model.childGates.clear();
      await d.start();
      await settledWork();
      const quietFrom = model.requests.length;
      await new Promise((r) => setTimeout(r, 2_000));
      assert.equal(model.requests.length, quietFrom, "no cancelled work starts again");
      assert.equal(childCalls("bob"), bobCalls, "the cancelled child is never resumed");
      assert.equal(childCalls("erin"), erinCalls, "the cancelled child is never resumed");
      assert.equal(childCalls("frank"), frankCalls, "a late answer revives nothing");

      const backup = await d.export();
      for (const [lane, running] of [
        ["meetings.cancel-model", []],
        ["planner.cancel-children", ["frank"]],
        ["meetings.death-intent", ["bob"]],
        ["planner.death-mid", ["erin"]],
      ])
        assertCancelled(conversationIn(backup, lane), lane, backup, running);
      assert.equal(
        conversationIn(backup, "meetings.cancel-model").children.length,
        0,
        "no child was started",
      );
      assert.equal(requested(13), sent13 + 1, "the cancelled capability call is never resent");
      assert.ok(
        backup
          .records("_appboundry_outbound")
          .some((r) => r.state === "unknown" && r.connection === "planner"),
      );
    });

    it("continues as the same organizational eve after a planned restart, with its history and its revocations", async () => {
      const before = await d.export();
      const linesBefore = before.records("_appboundry_agent_session_lines").length;
      await d.stop();
      const t = performance.now();
      await d.start();
      measure("plannedRestartToServingMs", since(t));
      const weekly = value(await ask("meetings", "user:alice", "weekly", []));
      measure("coldSessionRestore", weekly.start);
      assert.equal(weekly.status, "completed");
      const resumed = value(await ask("meetings", "user:alice", "cancel-model", []));
      assert.equal(resumed.status, "completed", "a cancelled conversation can be used again");
      value(await ask("planner", "user:paula", "release", ["dan"]));
      assert.equal(
        (await ask("notes", "user:alice", "notes", [])).ok,
        false,
        "a revocation survives restarts",
      );
      const after_ = await d.export();
      assert.ok(
        after_.records("_appboundry_agent_session_lines").length > linesBefore,
        "history is kept and extended",
      );
      assert.equal(after_.header.application.id, "org-eve");
      assert.deepEqual(
        [...new Set(after_.records("_appboundry_outbound").map((r) => r.consumer.applicationId))],
        ["org-eve"],
      );
      const weeklySessions = conversationIn(after_, "meetings.weekly");
      assert.equal(
        ofType(weeklySessions.parent.facts, "turn.settled").filter(
          (f) => f.data.outcome === "completed",
        ).length,
        3,
      );

      const status = await d.status();
      assert.deepEqual(status.work, {
        agentLanes: { open: 0, cancelling: 0, failed: 0 },
        outbound: { sending: 0, unknown: 2 },
      });
      measure(
        "memoryIdleAfterReleaseMiB",
        (await new Promise((r) => setTimeout(r, 4_000)), d.memory()),
      );
      measure("guestsAfterRelease", (await d.status()).runtime.guests);
      measure("storage", {
        bytes: after_.size,
        byCollection: Object.fromEntries(
          [...after_.bytes].filter(
            ([name]) =>
              name.startsWith("_appboundry_agent") ||
              name === "_appboundry_outbound" ||
              name === "_appboundry_model_calls",
          ),
        ),
        records: Object.fromEntries(
          after_.header.collections.filter((c) => c.records).map((c) => [c.name, c.records]),
        ),
      });

      const visible = [
        ...d.outputs,
        d.runtime.output(),
        JSON.stringify(status),
        ...readdirSync(d.state).map((f) => readFileSync(join(d.state, f), "utf8")),
        ...readdirSync(d.files).map((f) => readFileSync(join(d.files, f), "utf8")),
        ...readdirSync(work)
          .filter((f) => f.endsWith(".ndjson"))
          .map((f) => readFileSync(join(work, f), "utf8")),
      ];
      for (const secret of d.secrets)
        for (const text of visible)
          assert.ok(
            !text.includes(secret),
            "no credential appears in output, files, status or backups",
          );
      assert.deepEqual(
        readdirSync(d.state).sort(),
        ["appboundry-runtime.json", "appboundry-state.json"],
        "the installation holds only its binding and the running runtime's address",
      );
    });
  },
);
