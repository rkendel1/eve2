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
  sessionState,
  until,
} from "./support/production.mjs";

import {
  assertExactlyOnce,
  conversation,
  finalReply,
  helperModel,
  ofType,
} from "./support/durable.mjs";

describe(
  "eve's agent tool on AppBoundry: durable children across process death (agents@2)",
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
      await closeServers();
      await org?.close();
      cleanup();
    });

    const args = (
      conversation,
      helpers,
      { application = "meetings", person = "user:alice" } = {},
    ) =>
      baseDeliverArgs(conversation, `Ask helpers: ${helpers.join(", ")}.`, {
        application,
        assertion: org.assertion(application, person),
      });

    async function deployment({ agentIdleMs = 2_000, limits, agentResumeMs = 200 } = {}) {
      const model = helperModel();
      const config = {
        artifact,
        state: join(scratch("eve-durable-"), "state"),
        ...bindings({ modelUrl: await listen(model.server), providerUrl: repo.url }),
        authority: org.binding,
        agentIdleMs,
        agentResumeMs,
        ...(limits ? { limits } : {}),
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

    const settledAll = async (host, ms = 240_000) =>
      until(async () => (await host.obligations()).length === 0, ms);

    it("declares agents@3 and the resume and cancel functions, and keeps an agent without the tool on agents@1", async () => {
      const { manifest } = await artifactOf("child-agent");
      assert.equal(manifest.runtime.interfaces.agents, 3);
      assert.deepEqual(
        manifest.functions
          .filter((f) => f.agent)
          .map((f) => [f.name, f.agent.resume ?? null, f.agent.cancel ?? null]),
        [
          ["eve:deliver", "eve:resume", "eve:cancel"],
          ["eve:answer", "eve:resume", "eve:cancel"],
          ["eve:cancel", "eve:resume", "eve:cancel"],
          ["eve:resume", "eve:resume", "eve:cancel"],
        ],
      );
      const minimal = (await artifactOf("minimal-agent")).manifest;
      assert.equal(minimal.runtime.interfaces.agents, 1);
      assert.deepEqual(
        minimal.functions.filter((f) => f.agent).map((f) => f.name),
        ["eve:deliver", "eve:answer"],
      );
    });

    it("registers the lane's work, runs two children in one delivery, and settles it", async () => {
      const { model, config, first } = await deployment();
      const delivered = first.call("eve:deliver", args("weekly", ["bob", "carol"]));
      await until(async () =>
        (await first.obligations()).some((o) => o.lane === "meetings.weekly"),
      );
      const [registered] = await first.obligations();
      assert.deepEqual(
        {
          lane: registered.lane,
          state: registered.state,
          resume: registered.resume,
          principal: registered.principal,
          actor: registered.actor?.id,
        },
        {
          lane: "meetings.weekly",
          state: "open",
          resume: "eve:resume",
          principal: "app.meetings",
          actor: "user:alice",
        },
      );
      const result = await delivered;
      assert.equal(result.ok, true, JSON.stringify(result.error));
      assert.match(
        result.value.reply,
        /completed: Bob ships Friday\. \| completed: Carol ships Monday\./,
      );
      assert.deepEqual(await first.obligations(), []);
      await first.close();
      const stored = await conversation(config.state, "meetings.weekly");
      assertExactlyOnce(stored, ["bob", "carol"], model);
    });

    it("finishes after the host dies before any child exists", async () => {
      const { model, config, start, first } = await deployment();
      const parent = gate();
      model.firstGates.push(parent);
      void first.call("eve:deliver", args("before-child", ["bob"]));
      await until(() => model.firstGates.length === 0 && model.requests.length >= 1);
      await first.kill();
      parent.open();
      assert.equal(model.childCalls.get("bob") ?? 0, 0);
      const second = await start();
      await settledAll(second);
      await second.close();
      const stored = await conversation(config.state, "meetings.before-child");
      assert.match(finalReply(stored.parent.facts), /completed: Bob ships Friday\./);
      assertExactlyOnce(stored, ["bob"], model);
    });

    it("finishes after the host dies while the child's model call runs", async () => {
      const { model, config, start, first } = await deployment();
      model.childGates.set("bob", gate());
      void first.call("eve:deliver", args("child-started", ["bob"]));
      await until(() => (model.childCalls.get("bob") ?? 0) >= 1);
      await first.kill();
      model.childGates.get("bob").open();
      const second = await start();
      await settledAll(second);
      await second.close();
      const stored = await conversation(config.state, "meetings.child-started");
      assert.match(finalReply(stored.parent.facts), /completed: Bob ships Friday\./);
      assertExactlyOnce(stored, ["bob"], model);
    });

    it("restores the parent before the child finishes, and finishes when the child does", async () => {
      const { model, config, start, first } = await deployment();
      const bob = gate();
      model.childGates.set("bob", bob);
      void first.call("eve:deliver", args("child-running", ["bob"]));
      await until(() => (model.childCalls.get("bob") ?? 0) >= 1);
      await first.kill();
      const second = await start();
      await until(() => (model.childCalls.get("bob") ?? 0) >= 2);
      assert.equal((await second.obligations())[0]?.state, "open");
      bob.open();
      await settledAll(second);
      await second.close();
      const stored = await conversation(config.state, "meetings.child-running");
      assert.match(finalReply(stored.parent.facts), /completed: Bob ships Friday\./);
      assertExactlyOnce(stored, ["bob"], model);
    });

    it("finishes the parent with a child that completed before the host died", async () => {
      const { model, config, start, first } = await deployment();
      const parent = gate();
      model.parentGates.push(parent);
      void first.call("eve:deliver", args("child-done", ["bob"]));
      await until(() => model.parentGates.length === 0);
      await first.kill();
      const second = await start();
      await settledAll(second);
      await second.close();
      const stored = await conversation(config.state, "meetings.child-done");
      assert.match(finalReply(stored.parent.facts), /completed: Bob ships Friday\./);
      assert.equal(model.childCalls.get("bob"), 1, "the finished child does not run again");
      assertExactlyOnce(stored, ["bob"], model);
    });

    it("converges across repeated host deaths with one child done and one pending", async () => {
      const { model, config, start, first } = await deployment();
      const carol = gate();
      model.childGates.set("carol", carol);
      void first.call("eve:deliver", args("repeated", ["bob", "carol"]));
      await until(() => (model.childCalls.get("carol") ?? 0) >= 1);
      await first.kill();
      let host = await start();
      await until(() => (model.childCalls.get("carol") ?? 0) >= 2);
      await host.kill();
      host = await start();
      await until(() => (model.childCalls.get("carol") ?? 0) >= 3);
      carol.open();
      await settledAll(host);
      await host.kill();
      host = await start();
      await new Promise((r) => setTimeout(r, 1_000));
      assert.deepEqual(await host.obligations(), []);
      const calls = model.requests.length;
      await host.close();
      assert.equal(model.requests.length, calls, "nothing runs again once the work is settled");
      const stored = await conversation(config.state, "meetings.repeated");
      assert.match(
        finalReply(stored.parent.facts),
        /Bob ships Friday\..*Carol ships Monday\.|Carol ships Monday\..*Bob ships Friday\./,
      );
      assertExactlyOnce(stored, ["bob", "carol"], model);
    });

    it("releases the lane when its delivery runs out of time, keeps the work durable, and resumes it on a new instance", async () => {
      const { model, config, first } = await deployment({
        agentIdleMs: 0,
        limits: { maxActionMs: 8_000 },
      });
      const bob = gate();
      model.childGates.set("bob", bob);
      const result = await first.call("eve:deliver", args("budget", ["bob"]));
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "EXECUTION_LIMIT");
      const pending = await first.obligations();
      assert.equal(pending.length, 1);
      assert.equal(
        (await first.status()).agents.warm,
        0,
        "no instance is kept for the pending work",
      );
      bob.open();
      await settledAll(first);
      const status = await first.status();
      assert.ok(status.agents.started >= 2, "the resume ran on a new instance");
      assert.equal(status.agents.warm, 0);
      await first.close();
      const stored = await conversation(config.state, "meetings.budget");
      assert.match(finalReply(stored.parent.facts), /completed: Bob ships Friday\./);
      assertExactlyOnce(stored, ["bob"], model);
    });

    it("fails the call explicitly when the child's record is missing, and starts no new child", async () => {
      const { model, config, start, first } = await deployment();
      model.childGates.set("bob", gate());
      void first.call("eve:deliver", args("missing", ["bob"]));
      await until(() => (model.childCalls.get("bob") ?? 0) >= 1);
      await first.kill();
      const stored = await sessionState(config.state);
      const [child] = stored.byLane("meetings.missing").filter((doc) => {
        const owner = doc.record ? JSON.parse(doc.record).ownerKey : null;
        return owner && typeof owner === "object";
      });
      await stored.remove(child);
      await stored.close();
      const second = await start();
      await settledAll(second);
      await second.close();
      const after = await conversation(config.state, "meetings.missing");
      const linked = ofType(after.parent.facts, "child.sent").length > 0;
      assert.match(
        finalReply(after.parent.facts),
        linked
          ? new RegExp(`failed: .*could not read the agent's session ${child.sessionId}`)
          : /failed: .*could not confirm whether the agent received it/,
      );
      assert.equal(after.children.length, 0, "no new child is created");
      assert.equal(model.childCalls.get("bob"), 1);
    });

    it("reports a child's interrupted capability call as uncertain and never repeats it", async () => {
      const { model, config, start, first } = await deployment();
      void first.call("eve:deliver", args("uncertain", ["dan"]));
      await until(() => repo.received.some((r) => r.input.number === 13));
      const before = repo.received.filter((r) => r.input.number === 13).length;
      await first.kill();
      const second = await start();
      await settledAll(second);
      await second.close();
      assert.equal(
        repo.received.filter((r) => r.input.number === 13).length,
        before,
        "the in-flight call is not repeated",
      );
      const stored = await conversation(config.state, "meetings.uncertain");
      const reply = finalReply(stored.parent.facts);
      assert.match(
        reply,
        /interrupted your previous attempt at this step before its results were saved/,
      );
      assert.match(reply, /repo_changes_get/);
      assert.deepEqual(
        ofType(stored.children[0].facts, "call.settled").map((f) => [
          f.data.callId,
          f.data.outcome,
          f.data.reason,
        ]),
        [["call_dan_change", "abandoned", "step-interrupted"]],
        "the interrupted capability call is reported as abandoned, not repeated or reported done",
      );
      assertExactlyOnce(stored, ["dan"], model);
    });

    it("cancels pending work while its lane is free, and keeps it cancelled across a host death", async () => {
      const { model, config, start, first } = await deployment({
        limits: { maxActionMs: 8_000 },
        agentResumeMs: 120_000,
      });
      const bob = gate();
      model.childGates.set("bob", bob);
      const exhausted = await first.call("eve:deliver", args("cancelled", ["bob"]));
      assert.equal(exhausted.error?.code, "EXECUTION_LIMIT");
      assert.equal((await first.obligations())[0]?.state, "open");
      setTimeout(() => bob.open(), 5_000);
      const cancelled = await first.call("eve:cancel", {
        session: "meetings.cancelled",
        conversation: "cancelled",
        assertion: org.assertion("meetings", "user:alice"),
      });
      assert.equal(cancelled.ok, true, JSON.stringify(cancelled.error));
      assert.deepEqual(await first.obligations(), []);
      await first.kill();
      const calls = model.requests.length;
      const second = await start();
      await new Promise((r) => setTimeout(r, 2_000));
      assert.deepEqual(await second.obligations(), []);
      assert.equal(model.requests.length, calls, "no cancelled work runs again");
      await second.close();
      const stored = await conversation(config.state, "meetings.cancelled");
      const outcomes = ofType(stored.parent.facts, "turn.settled").map((f) => f.data.outcome);
      assert.ok(outcomes.includes("cancelled"), JSON.stringify(outcomes));
      assert.equal(
        ofType(stored.parent.facts, "call.settled").filter((f) => f.data.callId === "call_bob")
          .length,
        1,
      );
      assert.equal(stored.children.length, 1);
    });

    it("waits while the connection is disconnected, resumes when it reconnects, and never acts for a revoked one", async () => {
      const { model, config, start, first } = await deployment();
      const bob = gate();
      model.childGates.set("bob", bob);
      model.childGates.set("carol", gate());
      void first.call("eve:deliver", args("paused", ["bob"]));
      void first.call(
        "eve:deliver",
        args("revoked", ["carol"], { application: "planner", person: "user:paula" }),
      );
      await until(
        () => (model.childCalls.get("bob") ?? 0) >= 1 && (model.childCalls.get("carol") ?? 0) >= 1,
      );
      await first.operator("disconnect", { application: "meetings" });
      await first.operator("revoke", { application: "planner" });
      await first.kill();
      const second = await start();
      await new Promise((r) => setTimeout(r, 2_000));
      const waiting = Object.fromEntries((await second.obligations()).map((o) => [o.lane, o]));
      assert.equal(waiting["meetings.paused"].state, "open");
      assert.equal(waiting["planner.revoked"].state, "failed");
      assert.match(waiting["planner.revoked"].lastError, /revoked/);
      assert.equal(
        model.childCalls.get("bob"),
        1,
        "a disconnected application's work is not resumed",
      );
      assert.equal(
        model.childCalls.get("carol"),
        1,
        "a revoked application's work is never resumed",
      );
      bob.open();
      await second.operator("reconnect", { application: "meetings" });
      await until(async () =>
        (await second.obligations()).every((o) => o.lane !== "meetings.paused"),
      );
      assert.equal(model.childCalls.get("carol"), 1);
      await second.close();
      const stored = await conversation(config.state, "meetings.paused");
      assert.match(finalReply(stored.parent.facts), /completed: Bob ships Friday\./);
      assertExactlyOnce(stored, ["bob"], model);
    });

    it("resumes two applications' lanes after a host death, each in its own lane", async () => {
      const { model, config, start, first } = await deployment();
      const bob = gate();
      const carol = gate();
      model.childGates.set("bob", bob);
      model.childGates.set("carol", carol);
      void first.call("eve:deliver", args("shared", ["bob"]));
      void first.call(
        "eve:deliver",
        args("shared", ["carol"], { application: "planner", person: "user:paula" }),
      );
      await until(
        () => (model.childCalls.get("bob") ?? 0) >= 1 && (model.childCalls.get("carol") ?? 0) >= 1,
      );
      await first.kill();
      bob.open();
      carol.open();
      const second = await start();
      await settledAll(second);
      await second.close();
      const meetings = await conversation(config.state, "meetings.shared");
      const planner = await conversation(config.state, "planner.shared");
      assert.match(finalReply(meetings.parent.facts), /Bob ships Friday\./);
      assert.doesNotMatch(finalReply(meetings.parent.facts), /Carol/);
      assert.match(finalReply(planner.parent.facts), /Carol ships Monday\./);
      assert.doesNotMatch(finalReply(planner.parent.facts), /Bob/);
      assertExactlyOnce(meetings, ["bob"], model);
      assertExactlyOnce(planner, ["carol"], model);
    });
  },
);
