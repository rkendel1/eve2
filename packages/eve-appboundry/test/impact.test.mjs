import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { artifactOf, cleanup, needsAppBoundry, scratch } from "./support.mjs";
import {
  appPrincipal,
  bindings,
  closeServers,
  deliverArgs,
  hostProcess,
  listen,
  organization,
  provider,
  scriptedModel,
} from "./support/production.mjs";
import { text } from "./support/durable.mjs";
import { deployment as deploy, managedFeltDB, needsManagedFeltDB } from "./support/deployment.mjs";

const CONTRIBUTE = "knowledge.contribute";
const CONFIRM = "knowledge.confirm";
const READ = "knowledge.read";
const APPS = {
  meetings: ["repo.changes.get", CONTRIBUTE, READ],
  planner: [CONTRIBUTE, READ, CONFIRM],
  notes: [CONTRIBUTE, READ],
};
const GRANTS = {
  "user:alice": ["repo.changes.get", CONTRIBUTE, READ],
  "user:bob": [CONTRIBUTE, READ, CONFIRM],
  "user:carol": [CONTRIBUTE, READ],
  "user:dana": [CONTRIBUTE, READ],
};

const ok = (result) => {
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.value;
};
const refused = (result, reason) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.ok(
    result.error?.details?.reason === reason || result.error?.code === reason,
    JSON.stringify(result.error),
  );
};

function knowledgeOf(call) {
  const record = (app, person, args) => call(app, person, "knowledge:record", args).then(ok);
  const confirm = (app, person, claim) =>
    call(app, person, "knowledge:confirm", { claim }).then(ok);
  return {
    record,
    confirm,
    async established(app, person, args) {
      const recorded = await record(app, person, args);
      await confirm("planner", "user:bob", recorded.claim);
      return recorded.claim;
    },
  };
}

describe(
  "organizational change and impact in the one organizational eve",
  { skip: needsAppBoundry, timeout: 1_800_000 },
  () => {
    let org;
    let config;
    let host;
    let model;
    let repo;
    const call = (application, person, fn, args = {}) =>
      host.call(
        fn,
        { ...args, assertion: org.assertion(application, person) },
        appPrincipal(application),
      );
    const k = knowledgeOf(call);
    const assessments = (subject) =>
      call("notes", "user:dana", "knowledge:assessments", { subject, limit: 50 }).then(ok);

    let owner;
    let q1Owner;
    let q1Due;
    before(async () => {
      org = await organization(APPS);
      for (const [person, granted] of Object.entries(GRANTS)) await org.grant(person, granted);
      model = scriptedModel();
      repo = await provider();
      config = {
        artifact: (await artifactOf("minimal-agent")).path,
        state: join(scratch("eve-impact-"), "state"),
        ...bindings({ modelUrl: await listen(model.server), providerUrl: repo.url }),
        authority: org.binding,
        agentIdleMs: 2_000,
      };
      host = hostProcess(config);
      await host.ready;
      for (const application of Object.keys(APPS)) await org.connect(host.operator, application);
      owner = await k.established("meetings", "user:alice", {
        subject: "project:atlas",
        attribute: "owner",
        value: "person:alice",
      });
      await k.established("meetings", "user:alice", {
        subject: "project:atlas",
        attribute: "customer",
        value: "customer:northstar",
      });
      await k.established("meetings", "user:alice", {
        subject: "commitment:northstar-q1",
        attribute: "project",
        value: "project:atlas",
      });
      await k.established("meetings", "user:alice", {
        subject: "commitment:northstar-q1",
        attribute: "customer",
        value: "customer:northstar",
      });
      q1Owner = await k.established("meetings", "user:alice", {
        subject: "commitment:northstar-q1",
        attribute: "owner",
        value: "person:alice",
      });
      q1Due = await k.established("meetings", "user:alice", {
        subject: "commitment:northstar-q1",
        attribute: "due",
        value: "2027-01-15",
        source: { kind: "contract", ref: "northstar/sow-2026" },
      });
      await k.established("meetings", "user:alice", {
        subject: "commitment:northstar-q2",
        attribute: "project",
        value: "project:atlas",
      });
    });
    after(async () => {
      await host?.close();
      await org?.close();
      await closeServers();
    });

    it("tells a new observation from a repeated one and from a change; a repeat changes nothing", async () => {
      const before = (await assessments("project:atlas")).assessments.length;
      const repeat = await k.record("notes", "user:dana", {
        subject: "project:atlas",
        attribute: "owner",
        value: "person:alice",
        source: { kind: "meeting", ref: "notes/standup" },
      });
      assert.equal(repeat.claim, owner);
      assert.equal(repeat.corroborated, true);
      assert.equal(repeat.change.kind, "corroboration");
      const first = await k.record("notes", "user:dana", {
        subject: "project:atlas",
        attribute: "budget",
        value: 100000,
      });
      assert.equal(first.change.kind, "observation");
      assert.equal(
        first.change.assessment,
        null,
        "a first observation is not an organizational change",
      );
      assert.equal((await assessments("project:atlas")).assessments.length, before);
      const history = ok(await call("planner", "user:bob", "knowledge:history", { claim: owner }));
      assert.deepEqual(
        history.events.map((e) => e.type).filter((t) => t === "corroborated"),
        ["corroborated"],
      );
    });

    let ownership;
    it("assesses a proposed ownership change: what changed, what was believed, what is affected and why", async () => {
      const proposed = await k.record("notes", "user:dana", {
        subject: "project:atlas",
        attribute: "owner",
        value: "person:carol",
        source: { kind: "meeting", ref: "notes/reorg" },
      });
      assert.equal(proposed.change.kind, "proposed-change");
      assert.deepEqual(proposed.conflicts, [owner]);
      ownership = proposed.change.assessment;
      const a = ok(
        await call("planner", "user:bob", "knowledge:assessment", { assessment: ownership }),
      );
      assert.equal(a.status, "open");
      assert.equal(a.basis, "deterministic");
      assert.deepEqual(a.trigger.previous, {
        claim: owner,
        value: "person:alice",
        established: true,
      });
      assert.equal(a.trigger.next.value, "person:carol");
      assert.equal(a.trigger.next.established, false);
      assert.equal(a.trigger.by.application, "notes");
      const kinds = a.findings.map((f) => f.kind);
      assert.ok(kinds.includes("owner-changed"));
      assert.ok(
        kinds.includes("conflicts-with-established"),
        "the disagreement with the confirmed owner is visible",
      );
      const responsibility = a.findings.find(
        (f) => f.kind === "responsibility-with-previous-owner",
      );
      assert.equal(responsibility.subject, "commitment:northstar-q1");
      assert.equal(responsibility.claim, q1Owner);
      assert.deepEqual(
        responsibility.path.map((p) => [p.from, p.attribute, p.to]),
        [
          ["commitment:northstar-q1", "project", "project:atlas"],
          ["commitment:northstar-q1", "owner", "person:alice"],
        ],
      );
      const northstar = a.affected.find((x) => x.subject === "customer:northstar");
      assert.ok(northstar.path.length >= 1 && northstar.direct === true);
      assert.ok(a.proposals.every((p) => p.executed === false));
      assert.ok(
        a.proposals.some(
          (p) =>
            p.action === "reassign" &&
            p.target === "commitment:northstar-q1" &&
            p.capability === CONFIRM,
        ),
      );
      const current = ok(
        await call("notes", "user:dana", "knowledge:claims", {
          subject: "project:atlas",
          attribute: "owner",
          current: true,
        }),
      );
      assert.deepEqual(
        current.claims.map((c) => [c.value, c.established]),
        [
          ["person:alice", true],
          ["person:carol", false],
        ],
        "the earlier fact is not destroyed and the proposal is not established",
      );
    });

    it("separates acknowledging from deciding, and lets only an authority decide", async () => {
      const acknowledged = ok(
        await call("meetings", "user:alice", "knowledge:acknowledge", {
          assessment: ownership,
          reason: "Seen; checking with HR",
        }),
      );
      assert.equal(acknowledged.status, "reviewed");
      const still = ok(
        await call("notes", "user:dana", "knowledge:claims", {
          subject: "project:atlas",
          attribute: "owner",
          current: true,
        }),
      );
      assert.equal(still.claims.length, 2, "acknowledging approves nothing");
      refused(
        await call("meetings", "user:alice", "knowledge:decide", {
          assessment: ownership,
          outcome: "confirm",
          reason: "x",
        }),
        "CAPABILITY_NOT_CONNECTED",
      );
      refused(
        await call("planner", "user:carol", "knowledge:decide", {
          assessment: ownership,
          outcome: "confirm",
          reason: "x",
        }),
        "DELEGATION_DENIED",
      );
      const decided = ok(
        await call("planner", "user:bob", "knowledge:decide", {
          assessment: ownership,
          outcome: "confirm",
          reason: "Carol took over Atlas on Monday",
          key: "atlas-owner-decision",
        }),
      );
      const again = ok(
        await call("planner", "user:bob", "knowledge:decide", {
          assessment: ownership,
          outcome: "confirm",
          reason: "Carol took over Atlas on Monday",
          key: "atlas-owner-decision",
        }),
      );
      assert.deepEqual(again, decided, "a repeated decision is applied once");
      const now = ok(
        await call("notes", "user:dana", "knowledge:claims", {
          subject: "project:atlas",
          attribute: "owner",
          current: true,
        }),
      );
      assert.deepEqual(
        now.claims.map((c) => [c.value, c.established]),
        [["person:carol", true]],
      );
      const was = ok(await call("notes", "user:dana", "knowledge:history", { claim: owner }));
      assert.equal(was.claim.status, "superseded");
      const a = ok(
        await call("notes", "user:dana", "knowledge:assessment", { assessment: ownership }),
      );
      assert.equal(a.status, "resolved");
      assert.equal(a.decision.outcome, "confirm");
      assert.equal(a.decision.by.actor.id, "user:bob");
      assert.deepEqual(
        a.reviews.map((r) => [r.outcome, r.by.actor.id]),
        [["acknowledge", "user:alice"]],
      );
      assert.deepEqual(
        a.history.map((h) => h.type).filter((t) => t.startsWith("assessment.")),
        ["assessment.acknowledge", "assessment.confirm"],
      );
    });

    it("assesses a commitment date change: the customer, project, owner and related commitments, with no invented links", async () => {
      const moved = ok(
        await call("planner", "user:bob", "knowledge:supersede", {
          claim: q1Due,
          value: "2027-03-01",
          reason: "Northstar agreed a new date",
        }),
      );
      assert.equal(moved.change.kind, "change");
      const a = ok(
        await call("notes", "user:dana", "knowledge:assessment", {
          assessment: moved.change.assessment,
        }),
      );
      const date = a.findings.find((f) => f.kind === "date-changed");
      assert.deepEqual([date.from, date.to], ["2027-01-15", "2027-03-01"]);
      const related = a.findings.find((f) => f.kind === "related-commitment");
      assert.equal(related.subject, "commitment:northstar-q2");
      assert.deepEqual(
        related.path.map((p) => [p.from, p.attribute, p.to]),
        [
          ["commitment:northstar-q1", "project", "project:atlas"],
          ["project:atlas", "project", "commitment:northstar-q2"],
        ],
      );
      assert.deepEqual(a.missing, [], "every link of this commitment is known and confirmed");
      assert.ok(a.affected.some((x) => x.subject === "customer:northstar"));
      assert.equal(a.trigger.previous.value, "2027-01-15");
    });

    it("records missing and unconfirmed relationships instead of inventing them", async () => {
      const due = await k.established("notes", "user:dana", {
        subject: "commitment:orion-1",
        attribute: "due",
        value: "2027-05-01",
      });
      await k.record("notes", "user:dana", {
        subject: "commitment:orion-1",
        attribute: "customer",
        value: "customer:orion",
      });
      const moved = ok(
        await call("planner", "user:bob", "knowledge:supersede", {
          claim: due,
          value: "2027-06-01",
          reason: "slipped",
        }),
      );
      const a = ok(
        await call("notes", "user:dana", "knowledge:assessment", {
          assessment: moved.change.assessment,
        }),
      );
      assert.deepEqual(
        a.missing.map((m) => [m.attribute, m.reason]),
        [
          ["project", "the project of commitment:orion-1 is not known"],
          ["customer", "the customer of commitment:orion-1 is recorded but not confirmed"],
          ["owner", "the owner of commitment:orion-1 is not known"],
        ],
      );
      const orion = a.affected.find((x) => x.subject === "customer:orion");
      assert.equal(orion.direct, false, "a path through an unconfirmed claim is not direct");
    });

    it("supersedes an open assessment with a newer one, keeping both", async () => {
      const first = await k.record("notes", "user:dana", {
        subject: "project:atlas",
        attribute: "customer",
        value: "customer:polaris",
      });
      const second = await k.record("meetings", "user:alice", {
        subject: "project:atlas",
        attribute: "customer",
        value: "customer:vega",
      });
      const older = ok(
        await call("notes", "user:dana", "knowledge:assessment", {
          assessment: first.change.assessment,
        }),
      );
      assert.equal(older.status, "superseded");
      assert.equal(older.supersededBy, second.change.assessment);
      const newer = ok(
        await call("notes", "user:dana", "knowledge:assessment", {
          assessment: second.change.assessment,
        }),
      );
      assert.equal(newer.status, "open");
      assert.equal(
        newer.conflicts.length,
        2,
        "both disagreeing sources stay visible; recency chooses nothing",
      );
      refused(
        await call("planner", "user:bob", "knowledge:decide", {
          assessment: older.assessment,
          outcome: "reject",
          reason: "x",
        }),
        "INVALID_ARGUMENT",
      );
      const rejected = ok(
        await call("planner", "user:bob", "knowledge:decide", {
          assessment: newer.assessment,
          outcome: "resolve",
          keep: newer.trigger.previous.claim,
          reason: "Northstar is Atlas's customer",
        }),
      );
      assert.equal(rejected.decision.keep, newer.trigger.previous.claim);
      const customers = ok(
        await call("notes", "user:dana", "knowledge:claims", {
          subject: "project:atlas",
          attribute: "customer",
          current: true,
        }),
      );
      assert.deepEqual(
        customers.claims.map((c) => c.value),
        ["customer:northstar"],
      );
    });

    it("bounds traversal, and keeps each affected subject's path", async () => {
      for (let i = 0; i < 30; i++)
        await k.record("notes", "user:dana", {
          subject: `task:big-${i}`,
          attribute: "project",
          value: "project:big",
        });
      await k.established("notes", "user:dana", {
        subject: "project:big",
        attribute: "owner",
        value: "person:erin",
      });
      const proposed = await k.record("meetings", "user:alice", {
        subject: "project:big",
        attribute: "owner",
        value: "person:frank",
      });
      const a = ok(
        await call("notes", "user:dana", "knowledge:assessment", {
          assessment: proposed.change.assessment,
        }),
      );
      assert.equal(a.truncated, true);
      assert.ok(a.affected.length < 25);
      assert.ok(a.affected.every((x) => x.path.length >= 1 && x.path.length <= 2));
    });

    it("asks for revalidation of a revoked source's knowledge without invalidating it", async () => {
      const fromNotes = ok(
        await call("planner", "user:bob", "knowledge:claims", {
          application: "notes",
          current: true,
          limit: 100,
        }),
      );
      await host.operator("revoke", { application: "notes" });
      refused(
        await call("notes", "user:dana", "knowledge:record", {
          subject: "project:atlas",
          attribute: "note",
          value: "x",
        }),
        "CONNECTION_REVOKED",
      );
      refused(
        await call("meetings", "user:alice", "knowledge:revalidate", {
          application: "notes",
          reason: "revoked",
        }),
        "CAPABILITY_NOT_CONNECTED",
      );
      const revalidation = ok(
        await call("planner", "user:bob", "knowledge:revalidate", {
          application: "notes",
          reason: "notes was revoked on Tuesday",
        }),
      );
      assert.equal(revalidation.claims, fromNotes.claims.length);
      const a = ok(
        await call("planner", "user:bob", "knowledge:assessment", {
          assessment: revalidation.assessment,
        }),
      );
      assert.equal(a.trigger.kind, "source-revoked");
      assert.ok(a.findings.every((f) => f.kind === "needs-revalidation"));
      const after = ok(
        await call("planner", "user:bob", "knowledge:claims", {
          application: "notes",
          current: true,
          limit: 100,
        }),
      );
      assert.equal(
        after.claims.length,
        fromNotes.claims.length,
        "nothing is invalidated without evidence",
      );
    });

    it("processes concurrent changes without losing one, and survives a restart with every review", async () => {
      const subjects = [0, 1, 2, 3].map((i) => `project:p${i}`);
      for (const subject of subjects)
        await k.established("meetings", "user:alice", {
          subject,
          attribute: "owner",
          value: "person:alice",
        });
      const changes = await Promise.all(
        subjects.map((subject) =>
          k.record("meetings", "user:alice", { subject, attribute: "owner", value: "person:bob" }),
        ),
      );
      assert.ok(changes.every((c) => c.change.kind === "proposed-change" && c.change.assessment));
      assert.equal(new Set(changes.map((c) => c.change.assessment)).size, 4);
      await host.kill();
      host = hostProcess(config);
      await host.ready;
      const a = ok(
        await call("meetings", "user:alice", "knowledge:assessment", { assessment: ownership }),
      );
      assert.equal(a.status, "resolved");
      assert.equal(a.decision.by.actor.id, "user:bob");
      for (const c of changes)
        assert.equal(
          ok(
            await call("planner", "user:bob", "knowledge:assessment", {
              assessment: c.change.assessment,
            }),
          ).status,
          "open",
        );
    });

    it("tells eve of open changes in a conversation only when asked, bounded, and only for a person who may read knowledge", async () => {
      const asked = model.requests.length;
      ok(
        await host.call(
          "eve:deliver",
          {
            ...deliverArgs("atlas", "Alice asks for the private launch plan.", {
              application: "meetings",
              assertion: org.assertion("meetings", "user:alice"),
            }),
            subjects: ["project:p0"],
          },
          appPrincipal("meetings"),
        ),
      );
      const told = model.requests
        .slice(asked)
        .map((r) =>
          r.messages
            .filter((m) => m.role === "user")
            .map((m) => text(m.content))
            .join("\n"),
        )
        .join("\n");
      assert.match(told, /\[Organizational changes relevant to this conversation/);
      assert.match(
        told,
        /proposed-change: project:p0 owner was "person:alice" \(confirmed\), now "person:bob" \(not confirmed\)/,
      );
      assert.ok(told.length < 6_000);
      const before = model.requests.length;
      ok(
        await host.call(
          "eve:deliver",
          deliverArgs("atlas", "Alice continues.", {
            application: "meetings",
            assertion: org.assertion("meetings", "user:alice"),
          }),
          appPrincipal("meetings"),
        ),
      );
      assert.doesNotMatch(
        model.requests
          .slice(before)
          .map((r) => JSON.stringify(r.messages.at(-1)))
          .join(""),
        /Organizational changes/,
      );
      await org.grant("user:victor", [CONTRIBUTE]);
      const later = model.requests.length;
      ok(
        await host.call(
          "eve:deliver",
          {
            ...deliverArgs("victor", "Victor asks.", {
              application: "meetings",
              assertion: org.assertion("meetings", "user:victor"),
            }),
            subjects: ["project:p0"],
          },
          appPrincipal("meetings"),
        ),
      );
      assert.doesNotMatch(
        model.requests
          .slice(later)
          .map((r) => JSON.stringify(r.messages))
          .join(""),
        /Organizational changes/,
        "a person without knowledge.read is told nothing",
      );
      const everything = JSON.stringify(
        ok(await call("planner", "user:bob", "knowledge:assessments", { limit: 50 })),
      );
      assert.doesNotMatch(
        everything,
        /private launch plan/,
        "a conversation never becomes shared knowledge",
      );
      assert.equal(repo.received.length, 0, "no proposal was executed as an external effect");
    });
  },
);

describe(
  "the Atlas change on Managed FeltDB, through the deployed runtime",
  { skip: needsAppBoundry || needsManagedFeltDB, timeout: 1_800_000 },
  () => {
    let work;
    let org;
    let managed;
    let d;
    const tokens = {};
    const call = (application, person, fn, args = {}) =>
      d.call(tokens[application], fn, { ...args, assertion: org.assertion(application, person) });
    const k = knowledgeOf(call);

    before(async () => {
      work = scratch("eve-impact-managed-");
      const { path: artifact } = await artifactOf("minimal-agent");
      managed = await managedFeltDB(work, artifact);
      org = await organization(APPS);
      for (const [person, granted] of Object.entries(GRANTS)) await org.grant(person, granted);
      const model = scriptedModel();
      const repo = await provider();
      const bound = bindings({ modelUrl: await listen(model.server), providerUrl: repo.url });
      d = deploy({
        work,
        artifact,
        managed,
        model: bound.modelBinding,
        capabilities: bound.capabilityBindings,
        authority: org.binding,
      });
      await d.start();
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
    });
    after(async () => {
      if (d?.runtime?.child.exitCode === null) await d.stop();
      await org?.close();
      await managed?.close();
      await closeServers();
      cleanup();
    });

    it("detects, assesses, reviews and explains the Atlas change, across applications and a SIGKILL", async () => {
      const owner = await k.established("meetings", "user:alice", {
        subject: "project:atlas",
        attribute: "owner",
        value: "person:alice",
      });
      await k.established("meetings", "user:alice", {
        subject: "commitment:northstar-q1",
        attribute: "project",
        value: "project:atlas",
      });
      await k.established("meetings", "user:alice", {
        subject: "commitment:northstar-q1",
        attribute: "customer",
        value: "customer:northstar",
      });
      const q1Owner = await k.established("meetings", "user:alice", {
        subject: "commitment:northstar-q1",
        attribute: "owner",
        value: "person:alice",
      });
      await k.established("meetings", "user:alice", {
        subject: "commitment:northstar-q1",
        attribute: "due",
        value: "2027-01-15",
        source: { kind: "contract", ref: "northstar/sow-2026" },
      });

      const args = {
        subject: "project:atlas",
        attribute: "owner",
        value: "person:carol",
        source: { kind: "meeting", ref: "notes/reorg" },
        key: "atlas-reorg",
      };
      const change = await k.record("notes", "user:dana", args);
      const duplicate = await k.record("notes", "user:dana", args);
      assert.deepEqual(duplicate, change, "a duplicate delivery is applied once");
      const conflicting = await k.record("meetings", "user:alice", {
        subject: "project:atlas",
        attribute: "owner",
        value: "person:alice",
      });
      assert.equal(
        conflicting.corroborated,
        true,
        "Alice repeating the established owner corroborates it",
      );
      const id = change.change.assessment;
      const a = ok(await call("planner", "user:bob", "knowledge:assessment", { assessment: id }));
      assert.equal(a.trigger.previous.claim, owner);
      assert.ok(
        a.findings.some(
          (f) => f.kind === "responsibility-with-previous-owner" && f.claim === q1Owner,
        ),
      );
      assert.ok(a.findings.some((f) => f.kind === "conflicts-with-established"));

      refused(
        await call("planner", "user:carol", "knowledge:decide", {
          assessment: id,
          outcome: "confirm",
          reason: "mine",
        }),
        "DELEGATION_DENIED",
      );
      ok(
        await call("planner", "user:bob", "knowledge:decide", {
          assessment: id,
          outcome: "confirm",
          reason: "Confirmed with Carol's manager",
        }),
      );

      await d.kill();
      await d.start();

      const after = ok(
        await call("meetings", "user:alice", "knowledge:assessment", { assessment: id }),
      );
      assert.equal(after.status, "resolved");
      assert.equal(after.decision.by.actor.id, "user:bob");
      assert.ok(after.history.some((h) => h.type === "assessment.confirm"));
      const now = ok(
        await call("meetings", "user:alice", "knowledge:claims", {
          subject: "project:atlas",
          attribute: "owner",
          current: true,
        }),
      );
      assert.deepEqual(
        now.claims.map((c) => [c.value, c.established]),
        [["person:carol", true]],
      );
      const was = ok(await call("meetings", "user:alice", "knowledge:history", { claim: owner }));
      assert.equal(was.claim.status, "superseded");
      assert.equal(was.claim.supersededBy, now.claims[0].claim);
      const exported = await d.export();
      assert.ok(
        exported
          .records("knowledge_assessments")
          .some((x) => x.id === id && x.status === "resolved"),
      );
    });
  },
);
