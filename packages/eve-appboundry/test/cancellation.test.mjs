import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { artifactOf, cleanup, needsAppBoundry, scratch } from "./support.mjs";
import {
  bindings,
  closeServers,
  deliverArgs as baseDeliverArgs,
  gate,
  hostProcess,
  listen,
  organization,
  provider,
  until,
} from "./support/production.mjs";
import { conversation, helperModel, ofType } from "./support/durable.mjs";

const latencies = {};
const record = (kind, value) => (latencies[kind] ??= []).push(value);

describe(
  "cancelling eve's agent work on AppBoundry out of band (agents@3)",
  { skip: needsAppBoundry, timeout: 3_600_000 },
  () => {
    let org;
    let artifact;
    let repo;
    before(async () => {
      org = await organization({ meetings: ["repo.changes.get"], planner: ["repo.changes.get"] });
      await org.grant("user:alice", ["repo.changes.get"]);
      await org.grant("user:paula", ["repo.changes.get"]);
      ({ path: artifact } = await artifactOf("child-agent"));
      repo = await provider({ hang: new Set([13]) });
    });
    after(async () => {
      console.log(`CANCELLATION LATENCY ${JSON.stringify(latencies)}`);
      await closeServers();
      await org?.close();
      cleanup();
    });

    const args = (
      conversation,
      helpers,
      { application = "meetings", person = "user:alice" } = {},
    ) =>
      baseDeliverArgs(
        conversation,
        helpers.length ? `Ask helpers: ${helpers.join(", ")}.` : "Hello.",
        { application, assertion: org.assertion(application, person) },
      );
    const cancelArgs = (
      conversation,
      { application = "meetings", person = "user:alice" } = {},
    ) => ({
      session: `${application}.${conversation}`,
      conversation,
      assertion: org.assertion(application, person),
    });

    async function deployment({ agentResumeMs = 200 } = {}) {
      const model = helperModel();
      const config = {
        artifact,
        state: join(scratch("eve-cancel-"), "state"),
        ...bindings({ modelUrl: await listen(model.server), providerUrl: repo.url }),
        authority: org.binding,
        agentIdleMs: 2_000,
        agentResumeMs,
      };
      const start = async () => {
        const host = hostProcess(config);
        await host.ready;
        return host;
      };
      const first = await start();
      await org.connect(first.operator, "meetings");
      await org.connect(first.operator, "planner");
      return { model, config, start, first };
    }

    async function cancelTimed(host, conversation, running, kind, options) {
      const t = performance.now();
      const stoppedAt = running?.then(() => performance.now());
      const result = await host.call("eve:cancel", cancelArgs(conversation, options));
      const settled = performance.now();
      if (running)
        record(kind, {
          interruptMs: Math.round((await stoppedAt) - t),
          settleMs: Math.round(settled - t),
        });
      return result;
    }

    async function quiet(host, model, ms = 1_500) {
      const calls = model.requests.length;
      await new Promise((r) => setTimeout(r, ms));
      assert.equal(model.requests.length, calls, "no work starts after the cancellation");
      assert.deepEqual(await host.obligations(), []);
    }

    function assertCancelled(stored, helpers) {
      const turns = ofType(stored.parent.facts, "turn.settled");
      assert.equal(
        turns.at(-1).data.outcome,
        "cancelled",
        JSON.stringify(turns.map((t) => t.data.outcome)),
      );
      for (const call of ofType(stored.parent.facts, "call.requested").filter(
        (f) => f.data.capability?.kind === "agent",
      )) {
        assert.equal(
          ofType(stored.parent.facts, "call.settled").filter(
            (f) => f.data.callId === call.data.callId,
          ).length,
          1,
          `${call.data.callId} settles once`,
        );
      }
      assert.ok(stored.children.length <= helpers.length, "no child is created twice");
      for (const child of stored.children) {
        assert.equal(
          ofType(child.facts, "delivery.admitted").filter((f) =>
            f.data.deliveryId.startsWith("agent-session:"),
          ).length,
          1,
          "each child receives its task once",
        );
        assert.equal(ofType(child.facts, "turn.settled").length, 1, "each child's turn ends once");
      }
    }

    it("stops a running model call at once, starts no child, and ends the turn cancelled", async () => {
      const { model, config, first } = await deployment();
      const parent = gate();
      model.firstGates.push(parent);
      const running = first.call("eve:deliver", args("model-call", ["bob"]));
      await until(() => model.firstGates.length === 0 && model.requests.length >= 1);
      const cancelled = await cancelTimed(first, "model-call", running, "modelCall");
      const stopped = await running;
      assert.equal(stopped.error?.code, "CANCELLED");
      assert.equal(cancelled.ok, true, JSON.stringify(cancelled.error));
      assert.equal(cancelled.value.outcome, "cancelled");
      parent.open();
      await quiet(first, model);
      await first.close();
      const stored = await conversation(config.state, "meetings.model-call");
      assertCancelled(stored, ["bob"]);
      assert.equal(stored.children.length, 0, "no child was started");
      assert.equal(model.childCalls.get("bob") ?? 0, 0);
    });

    it("never runs a delivery queued before the cancellation", async () => {
      const { model, config, first } = await deployment();
      model.childGates.set("bob", gate());
      const running = first.call("eve:deliver", args("queued", ["bob"]));
      await until(() => (model.childCalls.get("bob") ?? 0) >= 1);
      const queued = first.call("eve:deliver", args("queued", ["carol"]));
      await new Promise((r) => setTimeout(r, 200));
      const t = performance.now();
      const cancelled = first.call("eve:cancel", cancelArgs("queued"));
      const refused = await queued;
      record("queued", { refusedMs: Math.round(performance.now() - t) });
      assert.deepEqual(
        [refused.error?.code, refused.error?.details?.started],
        ["CANCELLED", false],
      );
      assert.equal((await running).error?.code, "CANCELLED");
      assert.equal((await cancelled).ok, true);
      await quiet(first, model);
      await first.close();
      const stored = await conversation(config.state, "meetings.queued");
      assertCancelled(stored, ["bob"]);
      const consumed = ofType(stored.parent.facts, "delivery.consumed").map((f) =>
        JSON.stringify(f.data.parts),
      );
      assert.ok(
        consumed.every((parts) => !parts.includes("carol")),
        "the queued message was never admitted",
      );
      assert.equal(model.childCalls.get("carol") ?? 0, 0);
    });

    it("aborts a child's capability call, records its outcome as unknown, and never sends it again", async () => {
      const { model, config, first } = await deployment();
      const before = repo.received.filter((r) => r.input.number === 13).length;
      const running = first.call("eve:deliver", args("capability", ["dan"]));
      await until(() => repo.received.filter((r) => r.input.number === 13).length > before);
      const sent = repo.received.filter((r) => r.input.number === 13).length;
      const cancelled = await cancelTimed(first, "capability", running, "capabilityCall");
      assert.equal((await running).error?.code, "CANCELLED");
      assert.equal(cancelled.value.outcome, "cancelled");
      await quiet(first, model);
      const outbound = await first.outbound();
      assert.equal(outbound.length, 1);
      assert.equal(outbound[0].state, "unknown");
      assert.match(
        outbound[0].attempts.at(-1).error.message,
        /cancelled after its request was sent/,
      );
      await first.close();
      assert.equal(
        repo.received.filter((r) => r.input.number === 13).length,
        sent,
        "the uncertain call is never sent again",
      );
      const stored = await conversation(config.state, "meetings.capability");
      assertCancelled(stored, ["dan"]);
      assert.deepEqual(
        ofType(stored.children[0].facts, "turn.settled").map((f) => f.data.outcome),
        ["cancelled"],
      );
    });

    it("cancels a parent waiting on two children, one done and one running; a late answer revives nothing", async () => {
      const { model, config, first } = await deployment();
      const carol = gate();
      model.childGates.set("carol", carol);
      const running = first.call("eve:deliver", args("children", ["bob", "carol"]));
      await until(
        () => (model.childCalls.get("carol") ?? 0) >= 1 && (model.childCalls.get("bob") ?? 0) >= 1,
      );
      await new Promise((r) => setTimeout(r, 500));
      const cancelled = await cancelTimed(first, "children", running, "waitingOnChildren");
      assert.equal(cancelled.value.outcome, "cancelled");
      carol.open();
      await quiet(first, model, 2_000);
      await first.close();
      const stored = await conversation(config.state, "meetings.children");
      assertCancelled(stored, ["bob", "carol"]);
      const outcomes = Object.fromEntries(
        ofType(stored.parent.facts, "call.settled").map((f) => [f.data.callId, f.data.outcome]),
      );
      assert.equal(outcomes.call_carol, "interrupted");
      assert.ok(["completed", "interrupted"].includes(outcomes.call_bob), JSON.stringify(outcomes));
      assert.equal(model.childCalls.get("carol"), 1, "the late answer starts nothing");
    });

    it("settles a race between completion and cancellation to one outcome", async () => {
      const { model, config, first } = await deployment();
      const running = first.call("eve:deliver", args("race", []));
      await until(() => model.requests.length >= 1);
      const cancelled = await first.call("eve:cancel", cancelArgs("race"));
      const finished = await running;
      await quiet(first, model);
      await first.close();
      const stored = await conversation(config.state, "meetings.race");
      const turns = ofType(stored.parent.facts, "turn.settled");
      assert.equal(turns.length, 1, "one terminal outcome");
      assert.equal(
        cancelled.value.outcome,
        turns[0].data.outcome,
        "the cancel reports eve's outcome",
      );
      assert.equal(finished.ok, turns[0].data.outcome === "completed");
    });

    it("keeps the cancellation through a host death after its intent was stored, and never resumes the work", async () => {
      const { model, config, start, first } = await deployment({ agentResumeMs: 600_000 });
      model.childGates.set("bob", gate());
      void first.call("eve:deliver", args("death-intent", ["bob"]));
      await until(() => (model.childCalls.get("bob") ?? 0) >= 1);
      void first.call("eve:cancel", cancelArgs("death-intent"));
      await until(async () => (await first.obligations()).some((o) => o.cancel));
      await first.kill();
      const second = await start();
      await until(async () => (await second.obligations()).length === 0, 120_000);
      await quiet(second, model);
      await second.close();
      const stored = await conversation(config.state, "meetings.death-intent");
      assertCancelled(stored, ["bob"]);
      assert.equal(model.childCalls.get("bob"), 1, "the cancelled child is never resumed");
    });

    it("finishes the cancellation after a host death between the interruption and the settlement", async () => {
      const { model, config, start, first } = await deployment();
      model.childGates.set("bob", gate());
      const running = first.call("eve:deliver", args("death-mid", ["bob"]));
      await until(() => (model.childCalls.get("bob") ?? 0) >= 1);
      void first.call("eve:cancel", cancelArgs("death-mid"));
      assert.equal((await running).error?.code, "CANCELLED");
      await first.kill();
      const second = await start();
      await until(async () => (await second.obligations()).length === 0, 120_000);
      await quiet(second, model);
      await second.kill();
      const third = await start();
      await quiet(third, model);
      await third.close();
      const stored = await conversation(config.state, "meetings.death-mid");
      assertCancelled(stored, ["bob"]);
      assert.equal(model.childCalls.get("bob"), 1);
    });

    it("is idempotent, lets the conversation continue afterwards, and keeps other applications' work apart", async () => {
      const { model, config, first } = await deployment();
      model.childGates.set("bob", gate());
      const carol = gate();
      model.childGates.set("carol", carol);
      void first.call("eve:deliver", args("repeat", ["bob"]));
      const planner = first.call(
        "eve:deliver",
        args("repeat", ["carol"], { application: "planner", person: "user:paula" }),
      );
      await until(
        () => (model.childCalls.get("bob") ?? 0) >= 1 && (model.childCalls.get("carol") ?? 0) >= 1,
      );
      const [one, two] = await Promise.all([
        first.call("eve:cancel", cancelArgs("repeat")),
        first.call("eve:cancel", cancelArgs("repeat")),
      ]);
      assert.ok(one.ok || two.ok);
      const three = await first.call("eve:cancel", cancelArgs("repeat"));
      assert.equal(three.ok, true);
      const foreign = await first.call(
        "eve:cancel",
        {
          ...cancelArgs("repeat", { application: "planner", person: "user:paula" }),
          session: "meetings.repeat",
        },
        { id: "app.planner", type: "service", roles: ["member"] },
      );
      assert.equal(foreign.error?.details?.reason, "SESSION_OUTSIDE_CONNECTION");
      carol.open();
      const plannerResult = await planner;
      assert.equal(plannerResult.ok, true, "the other application's work is not cancelled");
      assert.match(plannerResult.value.reply, /Carol ships Monday/);
      await first.operator("disconnect", { application: "meetings" });
      await first.operator("reconnect", { application: "meetings" });
      const next = await first.call("eve:deliver", args("repeat", []));
      assert.equal(next.ok, true, JSON.stringify(next.error));
      await first.close();
      const stored = await conversation(config.state, "meetings.repeat");
      const turns = ofType(stored.parent.facts, "turn.settled").map((f) => f.data.outcome);
      assert.deepEqual(
        turns,
        ["cancelled", "completed"],
        "the cancelled turn is never resumed; the next one runs",
      );
      assert.equal(model.childCalls.get("bob"), 1);
    });

    it("refuses to cancel for a revoked application, whose work is never resumed", async () => {
      const { model, start, first } = await deployment();
      model.childGates.set("bob", gate());
      void first.call("eve:deliver", args("revoked", ["bob"]));
      await until(() => (model.childCalls.get("bob") ?? 0) >= 1);
      await first.operator("revoke", { application: "meetings" });
      const refused = await first.call("eve:cancel", cancelArgs("revoked"));
      assert.equal(refused.error?.details?.reason, "CONNECTION_REVOKED");
      await first.kill();
      const second = await start();
      await new Promise((r) => setTimeout(r, 2_000));
      const [obligation] = await second.obligations();
      assert.equal(obligation.state, "failed");
      assert.equal(model.childCalls.get("bob"), 1);
      await second.close();
    });
  },
);
