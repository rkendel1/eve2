import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { artifactOf, cleanup, hostModule, needsAppBoundry, scratch } from "./support.mjs";
import {
  appPrincipal,
  bindings,
  closeServers,
  hostProcess,
  listen,
  organization,
  provider,
  scriptedModel,
} from "./support/production.mjs";
import { deployment as deploy, managedFeltDB, needsManagedFeltDB } from "./support/deployment.mjs";

const CONTRIBUTE = "knowledge.contribute";
const CONFIRM = "knowledge.confirm";
const READ = "knowledge.read";
const APPS = {
  meetings: [CONTRIBUTE, READ],
  planner: [CONTRIBUTE, READ, CONFIRM],
  notes: [CONTRIBUTE, READ],
};
const GRANTS = {
  "user:alice": [CONTRIBUTE, READ],
  "user:bob": [CONTRIBUTE, READ, CONFIRM],
  "user:carol": [READ],
  "user:dana": [CONTRIBUTE, READ],
};

async function setUp(org) {
  for (const [person, granted] of Object.entries(GRANTS)) await org.grant(person, granted);
}

const ok = (result) => {
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.value;
};
const refused = (result, reason) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  if (reason)
    assert.ok(
      result.error?.details?.reason === reason || result.error?.code === reason,
      JSON.stringify(result.error),
    );
};

describe(
  "organizational knowledge in the one organizational eve",
  { skip: needsAppBoundry, timeout: 1_800_000 },
  () => {
    let org;
    let config;
    let host;
    const as = (application, person, fn, args = {}) =>
      host.call(
        fn,
        { ...args, assertion: org.assertion(application, person) },
        appPrincipal(application),
      );
    const restart = async () => {
      await host.kill();
      host = hostProcess(config);
      await host.ready;
    };

    before(async () => {
      org = await organization(APPS);
      await setUp(org);
      const model = scriptedModel();
      const repo = await provider();
      config = {
        artifact: (await artifactOf("minimal-agent")).path,
        state: join(scratch("eve-knowledge-"), "state"),
        ...bindings({ modelUrl: await listen(model.server), providerUrl: repo.url }),
        authority: org.binding,
        agentIdleMs: 2_000,
      };
      host = hostProcess(config);
      await host.ready;
      for (const application of Object.keys(APPS)) await org.connect(host.operator, application);
    });
    after(async () => {
      await host?.close();
      await org?.close();
      await closeServers();
    });

    let atlasOwner;
    it("records a claim with its provenance and finds it from another application and after a restart", async () => {
      const recorded = ok(
        await as("meetings", "user:alice", "knowledge:record", {
          subject: "project:atlas",
          attribute: "owner",
          value: "person:alice",
          source: {
            kind: "meeting",
            ref: "meetings/weekly/2026-11-30",
            note: "Alice said she owns Atlas",
          },
        }),
      );
      atlasOwner = recorded.claim;
      assert.deepEqual(recorded.conflicts, []);
      await restart();
      const seen = ok(
        await as("planner", "user:bob", "knowledge:claims", { subject: "project:atlas" }),
      );
      assert.equal(seen.claims.length, 1);
      const [claim] = seen.claims;
      assert.equal(claim.claim, atlasOwner);
      assert.equal(claim.value, "person:alice");
      assert.equal(claim.basis, "asserted");
      assert.equal(
        claim.established,
        false,
        "an assertion is not established until it is confirmed",
      );
      assert.deepEqual(claim.provenance, {
        kind: "person",
        application: "meetings",
        actor: { id: "user:alice", issuer: "feltkit:meetings" },
        conversation: null,
        source: {
          kind: "meeting",
          ref: "meetings/weekly/2026-11-30",
          note: "Alice said she owns Atlas",
        },
      });
      const byReference = ok(
        await as("notes", "user:dana", "knowledge:claims", { valueRef: "person:alice" }),
      );
      assert.deepEqual(
        byReference.claims.map((c) => c.claim),
        [atlasOwner],
      );
      const byApplication = ok(
        await as("notes", "user:dana", "knowledge:claims", { application: "meetings" }),
      );
      assert.ok(byApplication.claims.some((c) => c.claim === atlasOwner));
    });

    it("distinguishes what an application observed, a person asserted, and an authority confirmed; refuses inferences from applications", async () => {
      const observed = ok(
        await as("planner", "user:bob", "knowledge:record", {
          subject: "customer:northstar",
          attribute: "status",
          value: "active",
          basis: "observed",
          source: { kind: "system", ref: "salesforce:account/0019" },
        }),
      );
      refused(
        await as("meetings", "user:alice", "knowledge:record", {
          subject: "customer:northstar",
          attribute: "status",
          value: "churned",
          basis: "inferred",
        }),
        "INVALID_ARGUMENT",
      );
      const confirmed = ok(
        await as("planner", "user:bob", "knowledge:confirm", {
          claim: observed.claim,
          reason: "Salesforce is the system of record",
        }),
      );
      assert.deepEqual(confirmed.confirmation.by, { id: "user:bob", issuer: "feltkit:planner" });
      const history = ok(
        await as("meetings", "user:alice", "knowledge:history", { claim: observed.claim }),
      );
      assert.equal(history.claim.basis, "observed");
      assert.equal(history.claim.established, true);
      assert.deepEqual(
        history.events.filter((e) => e.type !== "change").map((e) => e.type),
        ["recorded", "confirmed"],
      );
      assert.equal(history.events.filter((e) => e.type !== "change")[1].by.actor.id, "user:bob");
      assert.equal(
        history.events.filter((e) => e.type !== "change")[1].reason,
        "Salesforce is the system of record",
      );
    });

    it("confirms only for a person with authority, through an application that contributes it", async () => {
      refused(
        await as("meetings", "user:alice", "knowledge:confirm", { claim: atlasOwner }),
        "CAPABILITY_NOT_CONNECTED",
      );
      refused(
        await as("planner", "user:carol", "knowledge:confirm", { claim: atlasOwner }),
        "DELEGATION_DENIED",
      );
      refused(
        await as("planner", "user:carol", "knowledge:record", {
          subject: "project:atlas",
          attribute: "budget",
          value: 1,
        }),
        "DELEGATION_DENIED",
      );
      const before = ok(
        await as("planner", "user:bob", "knowledge:history", { claim: atlasOwner }),
      );
      assert.equal(before.claim.established, false);
      assert.deepEqual(
        before.events.filter((e) => e.type !== "change").map((e) => e.type),
        ["recorded"],
        "a refused confirmation changes nothing",
      );
    });

    it("keeps disagreeing sources side by side, and resolves them only by an authorized decision", async () => {
      const fromMeetings = ok(
        await as("meetings", "user:alice", "knowledge:record", {
          subject: "project:atlas",
          attribute: "delivery",
          value: "2027-01-15",
        }),
      );
      const fromPlanner = ok(
        await as("planner", "user:bob", "knowledge:record", {
          subject: "project:atlas",
          attribute: "delivery",
          value: "2027-02-01",
        }),
      );
      assert.deepEqual(fromPlanner.conflicts, [fromMeetings.claim]);
      const current = ok(
        await as("notes", "user:dana", "knowledge:claims", {
          subject: "project:atlas",
          attribute: "delivery",
          current: true,
        }),
      );
      assert.equal(
        current.claims.length,
        2,
        "both claims stay current until someone with authority decides",
      );
      const context = ok(
        await as("notes", "user:dana", "knowledge:context", { subjects: ["project:atlas"] }),
      );
      assert.deepEqual(context.conflicts, [
        {
          subject: "project:atlas",
          attribute: "delivery",
          claims: [fromMeetings.claim, fromPlanner.claim],
        },
      ]);
      assert.match(context.text, /\[conflict\] project:atlas delivery/);
      refused(
        await as("meetings", "user:alice", "knowledge:resolve", {
          keep: fromMeetings.claim,
          reason: "mine",
        }),
        "CAPABILITY_NOT_CONNECTED",
      );
      const resolved = ok(
        await as("planner", "user:bob", "knowledge:resolve", {
          keep: fromPlanner.claim,
          reason: "The revised plan was approved on Friday",
        }),
      );
      assert.deepEqual(resolved.superseded, [fromMeetings.claim]);
      const loser = ok(
        await as("meetings", "user:alice", "knowledge:history", { claim: fromMeetings.claim }),
      );
      assert.equal(loser.claim.status, "superseded");
      assert.equal(loser.claim.supersededBy, fromPlanner.claim);
      assert.deepEqual(
        loser.events.filter((e) => e.type !== "change").map((e) => e.type),
        ["recorded", "superseded"],
      );
      const after = ok(
        await as("notes", "user:dana", "knowledge:context", { subjects: ["project:atlas"] }),
      );
      assert.deepEqual(after.conflicts, []);
      assert.ok(
        after.facts.some((f) => f.claim === fromPlanner.claim && f.label === "established"),
      );
      assert.ok(
        !after.facts.some((f) => f.claim === fromMeetings.claim),
        "a superseded claim is not current",
      );
    });

    it("supersedes a claim without losing it, and answers what was true at an earlier time", async () => {
      const before = new Date().toISOString();
      await new Promise((r) => setTimeout(r, 20));
      const next = ok(
        await as("planner", "user:bob", "knowledge:supersede", {
          claim: atlasOwner,
          value: "person:carol",
          reason: "Carol took over Atlas",
        }),
      );
      const old = ok(
        await as("meetings", "user:alice", "knowledge:history", { claim: atlasOwner }),
      );
      assert.equal(old.claim.status, "superseded");
      assert.equal(old.claim.supersededBy, next.claim);
      const now = ok(
        await as("meetings", "user:alice", "knowledge:claims", {
          subject: "project:atlas",
          attribute: "owner",
          current: true,
        }),
      );
      assert.deepEqual(
        now.claims.map((c) => [c.claim, c.value, c.established]),
        [[next.claim, "person:carol", true]],
      );
      const then = ok(
        await as("meetings", "user:alice", "knowledge:claims", {
          subject: "project:atlas",
          attribute: "owner",
          at: before,
        }),
      );
      assert.deepEqual(
        then.claims.map((c) => c.claim),
        [atlasOwner],
        "the earlier owner, as known then",
      );
      refused(
        await as("meetings", "user:alice", "knowledge:supersede", {
          claim: next.claim,
          value: "person:alice",
        }),
        "CAPABILITY_NOT_CONNECTED",
      );
    });

    it("keeps a disputed claim visible as disputed, and lets only its contributor retract a claim", async () => {
      const budget = ok(
        await as("meetings", "user:alice", "knowledge:record", {
          subject: "project:atlas",
          attribute: "budget",
          value: 120000,
        }),
      );
      ok(
        await as("notes", "user:dana", "knowledge:dispute", {
          claim: budget.claim,
          reason: "Finance approved 100000",
        }),
      );
      const context = ok(
        await as("planner", "user:bob", "knowledge:context", { subjects: ["project:atlas"] }),
      );
      const disputed = context.facts.find((f) => f.claim === budget.claim);
      assert.equal(disputed.label, "disputed");
      assert.match(
        context.text,
        new RegExp(`\\[disputed\\] project:atlas budget = 120000 \\(claim ${budget.claim}`),
      );
      refused(
        await as("notes", "user:dana", "knowledge:retract", { claim: budget.claim }),
        "FORBIDDEN",
      );
      ok(
        await as("meetings", "user:alice", "knowledge:retract", {
          claim: budget.claim,
          reason: "I had the old figure",
        }),
      );
      const history = ok(
        await as("planner", "user:bob", "knowledge:history", { claim: budget.claim }),
      );
      assert.equal(history.claim.status, "retracted");
      assert.deepEqual(
        history.events.filter((e) => e.type !== "change").map((e) => e.type),
        ["recorded", "disputed", "retracted"],
      );
      const after = ok(
        await as("planner", "user:bob", "knowledge:context", { subjects: ["project:atlas"] }),
      );
      assert.ok(
        !after.facts.some((f) => f.claim === budget.claim),
        "a retracted claim is not current",
      );
    });

    it("keeps temporal validity: an expired claim is not current, but is found at a time it held", async () => {
      const expired = ok(
        await as("planner", "user:bob", "knowledge:record", {
          subject: "customer:northstar",
          attribute: "contact",
          value: "person:erin",
          validFrom: "2025-01-01T00:00:00.000Z",
          validTo: "2026-01-01T00:00:00.000Z",
        }),
      );
      const current = ok(
        await as("planner", "user:bob", "knowledge:claims", {
          subject: "customer:northstar",
          attribute: "contact",
          current: true,
        }),
      );
      assert.deepEqual(current.claims, []);
      const then = ok(
        await as("planner", "user:bob", "knowledge:claims", {
          subject: "customer:northstar",
          attribute: "contact",
          at: "2025-06-01T00:00:00.000Z",
        }),
      );
      assert.deepEqual(
        then.claims,
        [],
        "it was recorded after that time, so it was not known then",
      );
      const all = ok(
        await as("planner", "user:bob", "knowledge:claims", {
          subject: "customer:northstar",
          attribute: "contact",
        }),
      );
      assert.equal(all.claims[0].claim, expired.claim);
      assert.equal(all.claims[0].validTo, "2026-01-01T00:00:00.000Z");
    });

    it("applies a repeated call with the same key once, and keeps concurrent contributions apart", async () => {
      const args = {
        subject: "system:salesforce",
        attribute: "authoritative-for",
        value: "customer.status",
        key: "sf-1",
      };
      const first = ok(await as("planner", "user:bob", "knowledge:record", args));
      const again = ok(await as("planner", "user:bob", "knowledge:record", args));
      assert.equal(again.claim, first.claim);
      const stored = ok(
        await as("planner", "user:bob", "knowledge:claims", { subject: "system:salesforce" }),
      );
      assert.equal(stored.claims.length, 1);

      const many = await Promise.all(
        ["user:alice", "user:dana"].flatMap((person, i) =>
          [0, 1, 2].map((n) =>
            as(i ? "notes" : "meetings", person, "knowledge:record", {
              subject: "team:platform",
              attribute: "member",
              value: `${person}-${n}`,
              cardinality: "many",
            }),
          ),
        ),
      );
      many.forEach(ok);
      const members = ok(
        await as("planner", "user:bob", "knowledge:claims", {
          subject: "team:platform",
          attribute: "member",
        }),
      );
      assert.equal(members.claims.length, 6);
      assert.equal(new Set(members.claims.map((c) => c.claim)).size, 6);

      const contested = ok(
        await as("meetings", "user:alice", "knowledge:record", {
          subject: "project:atlas",
          attribute: "phase",
          value: "build",
        }),
      );
      const [confirm, dispute] = await Promise.all([
        as("planner", "user:bob", "knowledge:confirm", { claim: contested.claim }),
        as("notes", "user:dana", "knowledge:dispute", {
          claim: contested.claim,
          reason: "We are still designing",
        }),
      ]);
      const history = ok(
        await as("planner", "user:bob", "knowledge:history", { claim: contested.claim }),
      );
      const applied = [confirm, dispute].filter((r) => r.ok).length;
      assert.ok(applied >= 1, "at least one concurrent change applies");
      for (const r of [confirm, dispute].filter((r) => !r.ok))
        assert.match(JSON.stringify(r.error), /CONFLICT|only an active claim/);
      assert.equal(
        history.events.filter((e) => e.type !== "change").length,
        1 + applied,
        "every applied change is on the record, and nothing else",
      );
    });

    it("refuses revoked applications and other applications' signatures; shared knowledge reveals no conversation", async () => {
      const before = ok(
        await as("notes", "user:dana", "knowledge:record", {
          subject: "project:atlas",
          attribute: "note",
          value: "kickoff done",
        }),
      );
      const forged = await host.call(
        "knowledge:record",
        {
          subject: "project:atlas",
          attribute: "owner",
          value: "person:mallory",
          assertion: org.assertion("meetings", "user:bob"),
        },
        appPrincipal("notes"),
      );
      refused(forged, "UNAUTHORIZED");
      await host.operator("revoke", { application: "notes" });
      refused(
        await as("notes", "user:dana", "knowledge:record", {
          subject: "project:atlas",
          attribute: "note",
          value: "x",
        }),
        "CONNECTION_REVOKED",
      );
      refused(
        await as("notes", "user:dana", "knowledge:claims", { subject: "project:atlas" }),
        "CONNECTION_REVOKED",
      );
      const kept = ok(
        await as("planner", "user:bob", "knowledge:history", { claim: before.claim }),
      );
      assert.equal(
        kept.claim.provenance.application,
        "notes",
        "what a revoked application contributed stays attributed to it",
      );
      refused(
        await host.call(
          "knowledge:apply",
          { op: "record", by: { application: "planner" }, args: {} },
          appPrincipal("planner"),
        ),
        "INTERNAL_FUNCTION",
      );
      refused(
        await host.call("knowledge:read", { mode: "claims", args: {} }, appPrincipal("planner")),
        "INTERNAL_FUNCTION",
      );
      const everything = ok(await as("planner", "user:bob", "knowledge:claims", { limit: 100 }));
      for (const claim of everything.claims) assert.ok(claim.provenance.conversation === null);
    });

    it("leaves a corrupted record as it is: reads report it, and the projection excludes it", async () => {
      const good = ok(
        await as("planner", "user:bob", "knowledge:record", {
          subject: "project:orion",
          attribute: "owner",
          value: "person:bob",
        }),
      );
      await host.close();
      const { openState } = await hostModule();
      const opened = openState(config.state, "org-eve");
      await opened.db.transaction({
        operations: [
          {
            collection: "knowledge_claims",
            id: "corrupt-1",
            requireAbsent: true,
            value: {
              schema: 1,
              subject: "project:orion",
              attribute: "owner",
              basis: "rumour",
              status: "active",
              provenance: {},
              recordedAt: "x",
            },
          },
        ],
      });
      await opened.db.close();
      host = hostProcess(config);
      await host.ready;
      const listed = ok(
        await as("planner", "user:bob", "knowledge:claims", { subject: "project:orion" }),
      );
      assert.deepEqual(
        listed.claims.map((c) => c.claim),
        [good.claim],
      );
      assert.deepEqual(
        listed.unreadable.map((u) => u.claim),
        ["corrupt-1"],
      );
      refused(
        await as("planner", "user:bob", "knowledge:history", { claim: "corrupt-1" }),
        "DATA_LOSS",
      );
      refused(
        await as("planner", "user:bob", "knowledge:confirm", { claim: "corrupt-1" }),
        "DATA_LOSS",
      );
      const context = ok(
        await as("planner", "user:bob", "knowledge:context", { subjects: ["project:orion"] }),
      );
      assert.deepEqual(
        context.facts.map((f) => f.claim),
        [good.claim],
      );
      assert.deepEqual(
        context.unreadable.map((u) => u.claim),
        ["corrupt-1"],
      );
    });
  },
);

describe(
  "organizational knowledge on Managed FeltDB, through the deployed runtime",
  { skip: needsAppBoundry || needsManagedFeltDB, timeout: 1_800_000 },
  () => {
    let work;
    let org;
    let managed;
    let d;
    const tokens = {};
    const as = (application, person, fn, args = {}) =>
      d.call(tokens[application], fn, { ...args, assertion: org.assertion(application, person) });

    before(async () => {
      work = scratch("eve-knowledge-managed-");
      const { path: artifact } = await artifactOf("minimal-agent");
      managed = await managedFeltDB(work, artifact);
      org = await organization(APPS);
      await setUp(org);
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

    it("keeps claims, their confirmations and their history through a SIGKILL of the runtime", async () => {
      const recorded = ok(
        await as("meetings", "user:alice", "knowledge:record", {
          subject: "project:atlas",
          attribute: "owner",
          value: "person:alice",
          key: "atlas-owner",
        }),
      );
      const disagreeing = ok(
        await as("planner", "user:bob", "knowledge:record", {
          subject: "project:atlas",
          attribute: "owner",
          value: "person:bob",
        }),
      );
      assert.deepEqual(disagreeing.conflicts, [recorded.claim]);
      ok(
        await as("planner", "user:bob", "knowledge:resolve", {
          keep: recorded.claim,
          reason: "Alice owns Atlas; Bob sponsors it",
        }),
      );
      const many = await Promise.all(
        [0, 1, 2, 3].map((n) =>
          as("notes", "user:dana", "knowledge:record", {
            subject: "team:atlas",
            attribute: "member",
            value: `person:m${n}`,
            cardinality: "many",
          }),
        ),
      );
      many.forEach(ok);
      await d.kill();
      await d.start();
      const replay = ok(
        await as("meetings", "user:alice", "knowledge:record", {
          subject: "project:atlas",
          attribute: "owner",
          value: "person:alice",
          key: "atlas-owner",
        }),
      );
      assert.equal(
        replay.claim,
        recorded.claim,
        "a retried call after the restart is the same claim",
      );
      const history = ok(
        await as("notes", "user:dana", "knowledge:history", { claim: recorded.claim }),
      );
      assert.equal(history.claim.established, true);
      assert.deepEqual(
        history.events.filter((e) => e.type !== "change").map((e) => e.type),
        ["recorded", "resolved"],
      );
      const loser = ok(
        await as("notes", "user:dana", "knowledge:history", { claim: disagreeing.claim }),
      );
      assert.equal(loser.claim.status, "superseded");
      const context = ok(
        await as("planner", "user:bob", "knowledge:context", {
          subjects: ["project:atlas", "team:atlas"],
        }),
      );
      assert.deepEqual(context.conflicts, []);
      assert.equal(context.facts.filter((f) => f.subject === "team:atlas").length, 4);
      assert.ok(context.facts.some((f) => f.claim === recorded.claim && f.label === "established"));
      const exported = await d.export();
      assert.ok(exported.records("knowledge_claims").length >= 6);
      assert.ok(exported.records("knowledge_events").length >= 7);
    });
  },
);
