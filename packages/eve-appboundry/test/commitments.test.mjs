import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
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
  meetings: [CONTRIBUTE, READ],
  planner: [CONTRIBUTE, READ, CONFIRM],
  notes: [CONTRIBUTE, READ],
  crm: [READ],
};
const GRANTS = {
  "user:alice": [CONTRIBUTE, READ],
  "user:bob": [CONTRIBUTE, READ, CONFIRM],
  "user:carol": [CONTRIBUTE, READ],
  "user:dana": [CONTRIBUTE, READ],
  "user:erin": [READ],
};

const ok = (result) => {
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.value;
};
const refused = (result, reason, message) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.ok(
    result.error?.details?.reason === reason || result.error?.code === reason,
    JSON.stringify(result.error),
  );
  if (message) assert.match(result.error.message, message);
};
const soon = (ms) => new Date(Date.now() + ms).toISOString();
const days = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

function commitmentsOf(call) {
  const as = (app, person) => (fn, args) => call(app, person, fn, args);
  const bob = as("planner", "user:bob");
  return {
    bob,
    async accepted(args) {
      ok(await call("meetings", "user:alice", "commitment:propose", args));
      return ok(
        await bob("commitment:accept", {
          commitment: args.commitment,
          reason: "agreed with the customer",
        }),
      );
    },
    get: (app, person, commitment) => call(app, person, "commitment:get", { commitment }).then(ok),
    list: (app, person, filter = {}) =>
      call(app, person, "commitment:list", { limit: 100, ...filter })
        .then(ok)
        .then((r) => r.commitments.map((c) => c.commitment)),
  };
}

describe(
  "organizational commitments and accountability in the one organizational eve",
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
    const c = commitmentsOf(call);

    before(async () => {
      org = await organization(APPS);
      for (const [person, granted] of Object.entries(GRANTS)) await org.grant(person, granted);
      model = scriptedModel();
      repo = await provider();
      config = {
        artifact: (await artifactOf("minimal-agent")).path,
        state: join(scratch("eve-commitments-"), "state"),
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

    it("keeps a proposal apart from an accepted commitment, and accepts only on an authorized decision", async () => {
      const args = {
        commitment: "commitment:northstar-sso",
        outcome: "Single sign-on live for Northstar",
        beneficiary: "customer:northstar",
        project: "project:atlas",
        owner: "person:alice",
        due: days(40),
        source: { kind: "meeting", ref: "meetings/kickoff" },
        key: "sso-proposal",
      };
      const proposed = ok(await call("meetings", "user:alice", "commitment:propose", args));
      assert.deepEqual(
        ok(await call("meetings", "user:alice", "commitment:propose", args)),
        proposed,
        "a duplicate delivery is applied once",
      );
      refused(
        await call("meetings", "user:alice", "commitment:propose", { ...args, key: undefined }),
        "INVALID_ARGUMENT",
        /already exists/,
      );
      let got = await c.get("notes", "user:dana", "commitment:northstar-sso");
      assert.equal(got.lifecycle, "proposed");
      assert.equal(got.health, "unknown");
      assert.equal(got.owner, null, "a proposed owner is not an owner");
      assert.ok(got.reasons.some((r) => r.kind === "awaiting-confirmation"));
      assert.ok(
        got.recommendations.some(
          (r) =>
            r.action === "accept-or-cancel" && r.capability === CONFIRM && r.executed === false,
        ),
      );
      assert.ok(
        got.claims.every((claim) => !claim.established),
        "nothing is established by a proposal",
      );

      refused(
        await call("meetings", "user:alice", "commitment:accept", { commitment: args.commitment }),
        "CAPABILITY_NOT_CONNECTED",
      );
      refused(
        await call("planner", "user:carol", "commitment:accept", { commitment: args.commitment }),
        "DELEGATION_DENIED",
      );
      refused(
        await call("planner", "user:bob", "knowledge:record", {
          subject: args.commitment,
          attribute: "lifecycle",
          value: "accepted",
        }),
        "INVALID_ARGUMENT",
        /only through the commitment actions/,
      );
      const accepted = ok(
        await c.bob("commitment:accept", {
          commitment: args.commitment,
          reason: "Northstar signed the order",
        }),
      );
      assert.equal(accepted.lifecycle, "accepted");
      refused(
        await c.bob("commitment:accept", { commitment: args.commitment }),
        "INVALID_ARGUMENT",
        /only a proposed commitment/,
      );
      got = await c.get("crm", "user:erin", args.commitment);
      assert.equal(got.lifecycle, "accepted");
      assert.equal(got.owner, "person:alice");
      assert.equal(got.health, "on-track");
      const lifecycle = got.claims.filter((claim) => claim.attribute === "lifecycle");
      assert.deepEqual(
        lifecycle.map((claim) => [claim.value, claim.status]),
        [
          ["proposed", "superseded"],
          ["accepted", "active"],
        ],
      );
      assert.equal(lifecycle[1].confirmation.by.id, "user:bob");
      assert.equal(lifecycle[0].provenance.actor.id, "user:alice");

      ok(
        await call("notes", "user:dana", "commitment:propose", {
          commitment: "commitment:northstar-training",
          outcome: "Train Northstar's administrators",
          beneficiary: "customer:northstar",
          basis: "inferred",
          conversation: "conv-17",
          source: { kind: "conversation-summary", note: '"we will train their admins"' },
        }),
      );
      refused(
        await c.bob("commitment:accept", { commitment: "commitment:northstar-training" }),
        "INVALID_ARGUMENT",
        /acceptInference/,
      );
      assert.deepEqual(await c.list("crm", "user:erin", { awaitingConfirmation: true }), [
        "commitment:northstar-training",
      ]);
    });

    it("distinguishes a target from a due date, an assignment from its acknowledgement, and execution evidence from fulfillment", async () => {
      ok(
        await call("meetings", "user:alice", "commitment:propose", {
          commitment: "commitment:northstar-reports",
          outcome: "Monthly usage reports for Northstar",
          beneficiary: "customer:northstar",
          project: "project:atlas",
          owner: "person:bob",
          target: days(20),
        }),
      );
      ok(await c.bob("commitment:accept", { commitment: "commitment:northstar-reports" }));
      let got = await c.get("crm", "user:erin", "commitment:northstar-reports");
      assert.equal(got.due, null);
      assert.equal(got.health, "unknown", "a target date is not a confirmed due date");
      assert.ok(got.reasons.some((r) => r.kind === "no-confirmed-date"));
      assert.ok(got.recommendations.some((r) => r.action === "confirm-due-date"));
      assert.ok(got.reasons.some((r) => r.kind === "owner-not-acknowledged"));

      refused(
        await call("meetings", "user:alice", "commitment:acknowledge", {
          commitment: "commitment:northstar-reports",
        }),
        "FORBIDDEN",
      );
      const account = ok(
        await call("planner", "user:bob", "knowledge:record", {
          subject: "person:bob",
          attribute: "account",
          value: "user:bob",
        }),
      );
      ok(await call("planner", "user:bob", "knowledge:confirm", { claim: account.claim }));
      ok(
        await call("planner", "user:bob", "commitment:acknowledge", {
          commitment: "commitment:northstar-reports",
        }),
      );
      ok(
        await c.bob("commitment:amend", {
          commitment: "commitment:northstar-reports",
          attribute: "due",
          value: days(25),
          reason: "agreed in the steering meeting",
        }),
      );
      got = await c.get("crm", "user:erin", "commitment:northstar-reports");
      assert.equal(got.health, "on-track");

      const deployed = ok(
        await call("notes", "user:dana", "commitment:evidence", {
          commitment: "commitment:northstar-reports",
          evidence: { kind: "deployment", ref: "deploy/8812", note: "The deployment succeeded" },
        }),
      );
      assert.equal(deployed.fulfilled, false);
      got = await c.get("crm", "user:erin", "commitment:northstar-reports");
      assert.equal(got.lifecycle, "accepted", "execution evidence does not fulfil a promise");
      refused(
        await call("notes", "user:dana", "commitment:fulfill", {
          commitment: "commitment:northstar-reports",
          evidence: deployed.claim,
          reason: "deployed",
        }),
        "CAPABILITY_NOT_CONNECTED",
      );
      assert.equal(
        (
          await c.bob("commitment:fulfill", {
            commitment: "commitment:northstar-reports",
            evidence: deployed.claim,
          })
        ).ok,
        false,
        "a fulfillment gives its reason",
      );
    });

    it("assesses an ownership change through K2, flags the unowned commitment, and records the authorized reassignment", async () => {
      const subject = "commitment:northstar-sso";
      const project = ok(
        await call("planner", "user:bob", "knowledge:record", {
          subject: "project:atlas",
          attribute: "owner",
          value: "person:alice",
        }),
      );
      ok(await call("planner", "user:bob", "knowledge:confirm", { claim: project.claim }));
      assert.deepEqual(await c.list("crm", "user:erin", { owner: "person:alice" }), [subject]);
      const moved = ok(
        await c.bob("knowledge:supersede", {
          claim: project.claim,
          value: "person:carol",
          reason: "reorganisation",
        }),
      );
      const projectChange = ok(
        await call("crm", "user:erin", "knowledge:assessment", {
          assessment: moved.change.assessment,
        }),
      );
      assert.ok(
        projectChange.findings.some(
          (f) => f.kind === "responsibility-with-previous-owner" && f.subject === subject,
        ),
      );

      const released = ok(
        await call("notes", "user:dana", "commitment:release", {
          commitment: subject,
          owner: "person:alice",
          reason: "Alice moved to the platform team",
          source: { kind: "hr-system", ref: "hr/transfer-311" },
        }),
      );
      const a = ok(
        await call("crm", "user:erin", "knowledge:assessment", {
          assessment: released.change.assessment,
        }),
      );
      assert.equal(a.trigger.kind, "owner-released");
      assert.ok(a.missing.some((m) => m.subject === subject && m.attribute === "owner"));
      assert.ok(a.proposals.some((p) => p.action === "assign-owner" && p.executed === false));
      let got = await c.get("crm", "user:erin", subject);
      assert.equal(got.lifecycle, "accepted", "the commitment remains active");
      assert.equal(got.owner, null);
      assert.equal(got.health, "at-risk");
      assert.match(
        got.reasons.find((r) => r.kind === "unowned").message,
        /person:alice is no longer responsible/,
      );
      assert.ok(
        got.recommendations.some((r) => r.action === "assign-owner" && r.capability === CONFIRM),
      );
      assert.deepEqual(await c.list("crm", "user:erin", { unowned: true }), [subject]);

      refused(
        await call("planner", "user:carol", "commitment:assign", {
          commitment: subject,
          owner: "person:carol",
          reason: "me",
        }),
        "DELEGATION_DENIED",
      );
      const assigned = ok(
        await c.bob("commitment:assign", {
          commitment: subject,
          owner: "person:carol",
          reason: "Carol leads Atlas now",
          source: { kind: "decision", ref: "atlas/staffing-4" },
        }),
      );
      got = await c.get("crm", "user:erin", subject);
      assert.equal(got.owner, "person:carol");
      const owners = got.claims.filter((claim) => claim.attribute === "owner");
      assert.equal(owners.length, 2);
      const alice = owners.find((o) => o.value === "person:alice");
      assert.ok(alice.validTo, "Alice's ownership ended, and is kept");
      const carol = owners.find((o) => o.claim === assigned.claim);
      assert.equal(carol.confirmation.by.id, "user:bob");
      assert.equal(carol.provenance.application, "planner");
      assert.deepEqual(carol.provenance.source, {
        kind: "decision",
        ref: "atlas/staffing-4",
        note: null,
      });
      assert.ok(
        got.history.some(
          (e) => e.type === "ended" && e.claim === alice.claim && e.by.actor.id === "user:dana",
        ),
      );
    });

    it("explains a blocked dependency's path, and assesses a date change without amending dependents", async () => {
      await c.accepted({
        commitment: "commitment:atlas-idp",
        outcome: "Identity provider contract",
        beneficiary: "project:atlas",
        owner: "person:carol",
        due: days(30),
      });
      ok(
        await call("meetings", "user:alice", "commitment:depend", {
          commitment: "commitment:northstar-sso",
          on: "commitment:atlas-idp",
          reason: "SSO needs the identity provider",
        }),
      );
      ok(
        await call("meetings", "user:alice", "commitment:block", {
          commitment: "commitment:atlas-idp",
          reason: "the vendor has not signed",
          source: { kind: "procurement", ref: "po-77" },
        }),
      );
      const got = await c.get("crm", "user:erin", "commitment:northstar-sso");
      assert.equal(got.health, "blocked");
      const blocked = got.reasons.find((r) => r.kind === "dependency-blocked");
      assert.deepEqual(blocked.path, ["commitment:northstar-sso", "commitment:atlas-idp"]);
      assert.match(blocked.message, /the vendor has not signed/);
      assert.ok(
        got.recommendations.some(
          (r) => r.action === "review-dependency" && r.target === "commitment:atlas-idp",
        ),
      );
      assert.ok(
        (await c.list("crm", "user:erin", { health: "blocked" })).includes(
          "commitment:northstar-sso",
        ),
      );

      const before = got.due;
      const amended = ok(
        await c.bob("commitment:amend", {
          commitment: "commitment:atlas-idp",
          attribute: "due",
          value: days(50),
          reason: "vendor delay",
        }),
      );
      const a = ok(
        await call("crm", "user:erin", "knowledge:assessment", {
          assessment: amended.change.assessment,
        }),
      );
      assert.ok(a.findings.some((f) => f.kind === "date-changed"));
      const dependent = a.affected.find((x) => x.subject === "commitment:northstar-sso");
      assert.ok(dependent, JSON.stringify(a.affected));
      assert.equal(dependent.path[0].attribute, "depends-on");
      assert.equal(
        (await c.get("crm", "user:erin", "commitment:northstar-sso")).due,
        before,
        "a dependent is not amended",
      );
      const idp = await c.get("crm", "user:erin", "commitment:atlas-idp");
      assert.deepEqual(
        idp.claims
          .filter((claim) => claim.attribute === "due")
          .map((claim) => claim.status)
          .sort(),
        ["active", "superseded"],
      );
    });

    it("finds an overdue commitment from the clock, fulfils it on evidence, keeps the overdue history, and records a dispute", async () => {
      const subject = "commitment:northstar-export";
      await c.accepted({
        commitment: subject,
        outcome: "Data export for Northstar",
        beneficiary: "customer:northstar",
        owner: "person:bob",
        due: soon(4_000),
      });
      assert.equal((await c.get("crm", "user:erin", subject)).health, "on-track");
      await sleep(4_500);
      const review = ok(
        await call("notes", "user:dana", "commitment:review", { commitment: subject }),
      );
      assert.equal(review.health, "overdue");
      assert.ok(
        review.recommendations.some((r) => r.action === "request-fulfillment-evidence-or-new-date"),
      );
      assert.ok((await c.list("crm", "user:erin", { health: "overdue" })).includes(subject));
      const evidence = ok(
        await call("notes", "user:dana", "commitment:evidence", {
          commitment: subject,
          evidence: { kind: "customer-acceptance", ref: "northstar/signoff-17" },
        }),
      );
      const fulfilled = ok(
        await c.bob("commitment:fulfill", {
          commitment: subject,
          evidence: evidence.claim,
          reason: "Northstar signed off the export",
        }),
      );
      assert.equal(fulfilled.lifecycle, "fulfilled");
      assert.equal(fulfilled.health.health, "fulfilled");
      assert.deepEqual(fulfilled.health.superseded, [review.assessment]);
      const old = ok(
        await call("crm", "user:erin", "knowledge:assessment", { assessment: review.assessment }),
      );
      assert.equal(old.status, "superseded");
      assert.equal(old.trigger.next.value, "overdue", "the overdue assessment is kept");
      assert.ok((await c.list("crm", "user:erin", { recentlyFulfilled: true })).includes(subject));

      ok(
        await call("meetings", "user:alice", "knowledge:dispute", {
          claim: evidence.claim,
          reason: "the sign-off covered only the pilot",
        }),
      );
      const got = await c.get("crm", "user:erin", subject);
      assert.equal(got.lifecycle, "fulfilled");
      assert.equal(got.disputed, true);
      assert.ok(got.recommendations.some((r) => r.action === "review-fulfillment-evidence"));
    });

    it("applies concurrent updates without losing one", async () => {
      const subjects = [0, 1, 2, 3].map((i) => `commitment:batch-${i}`);
      for (const commitment of subjects)
        await c.accepted({
          commitment,
          outcome: `batch ${commitment}`,
          beneficiary: "customer:northstar",
          owner: "person:bob",
          due: days(60),
        });
      const results = await Promise.all([
        ...subjects.map((commitment, i) =>
          c.bob("commitment:amend", {
            commitment,
            attribute: "due",
            value: days(61 + i),
            reason: "re-plan",
          }),
        ),
        c.bob("commitment:amend", {
          commitment: subjects[0],
          attribute: "outcome",
          value: "batch zero, revised",
          reason: "scope",
        }),
      ]);
      results.forEach(ok);
      for (const [i, commitment] of subjects.entries()) {
        const got = await c.get("crm", "user:erin", commitment);
        assert.equal(got.due, days(61 + i));
        assert.equal(
          got.claims.filter((claim) => claim.attribute === "due" && claim.status === "active")
            .length,
          1,
        );
      }
      assert.equal((await c.get("crm", "user:erin", subjects[0])).outcome, "batch zero, revised");
    });

    it("answers accountability queries across applications and keeps a revoked source's commitments for review", async () => {
      assert.ok(
        (await c.list("crm", "user:erin", { project: "project:atlas" })).includes(
          "commitment:northstar-sso",
        ),
      );
      assert.ok(
        (await c.list("crm", "user:erin", { beneficiary: "customer:northstar" })).includes(
          "commitment:northstar-export",
        ),
      );
      assert.ok(
        (await c.list("crm", "user:erin", { owner: "person:carol" })).includes(
          "commitment:northstar-sso",
        ),
      );
      assert.ok((await c.list("crm", "user:erin", { awaitingReview: true })).length > 0);
      refused(
        await call("crm", "user:erin", "commitment:propose", {
          commitment: "commitment:x",
          outcome: "x",
          beneficiary: "customer:x",
        }),
        "CAPABILITY_NOT_CONNECTED",
      );

      await host.operator("revoke", { application: "notes" });
      refused(await call("notes", "user:dana", "commitment:list", {}), "CONNECTION_REVOKED");
      const revalidation = ok(
        await c.bob("knowledge:revalidate", { application: "notes", reason: "notes was revoked" }),
      );
      const a = ok(
        await call("crm", "user:erin", "knowledge:assessment", {
          assessment: revalidation.assessment,
        }),
      );
      assert.ok(a.findings.some((f) => f.subject === "commitment:northstar-training"));
      assert.ok(
        a.findings.some((f) => f.subject === "commitment:northstar-export"),
        "evidence from notes is flagged for review",
      );
      assert.equal(
        (await c.get("crm", "user:erin", "commitment:northstar-training")).lifecycle,
        "proposed",
        "nothing is erased",
      );
      assert.equal(
        (await c.get("crm", "user:erin", "commitment:northstar-export")).lifecycle,
        "fulfilled",
      );
    });

    it("gives eve a bounded, labelled view of relevant commitments in a turn, and only when the person may read them", async () => {
      const asked = model.requests.length;
      ok(
        await host.call(
          "eve:deliver",
          {
            ...deliverArgs("atlas-k3", "Alice asks where Atlas stands.", {
              application: "meetings",
              assertion: org.assertion("meetings", "user:alice"),
            }),
            subjects: ["project:atlas"],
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
      assert.match(told, /\[Organizational commitments relevant to this conversation/);
      assert.match(told, /commitment:northstar-sso: accepted, health blocked; owner person:carol/);
      assert.match(told, /commitment:northstar-reports: accepted, health on-track/);
      assert.ok(told.length < 8_000);
      await org.grant("user:frank", [CONTRIBUTE]);
      const later = model.requests.length;
      ok(
        await host.call(
          "eve:deliver",
          {
            ...deliverArgs("frank", "Frank asks.", {
              application: "meetings",
              assertion: org.assertion("meetings", "user:frank"),
            }),
            subjects: ["project:atlas"],
          },
          appPrincipal("meetings"),
        ),
      );
      assert.doesNotMatch(
        model.requests
          .slice(later)
          .map((r) => JSON.stringify(r.messages))
          .join(""),
        /Organizational commitments/,
      );
      assert.equal(repo.received.length, 0, "no recommendation was executed");
    });

    it("keeps every commitment, its evidence, ownership, assessments and history across a restart", async () => {
      const before = ok(await call("crm", "user:erin", "commitment:list", { limit: 100 }));
      const detail = await c.get("crm", "user:erin", "commitment:northstar-sso");
      await host.kill();
      host = hostProcess(config);
      await host.ready;
      const afterList = ok(await call("crm", "user:erin", "commitment:list", { limit: 100 }));
      const strip = (list) =>
        list.commitments.map((c) => ({
          ...c,
          at: undefined,
          recommendations: undefined,
          reasons: c.reasons.map((r) => r.kind),
        }));
      assert.deepEqual(strip(afterList), strip(before));
      const again = await c.get("crm", "user:erin", "commitment:northstar-sso");
      assert.deepEqual(again.claims, detail.claims);
      assert.deepEqual(again.history, detail.history);
      assert.deepEqual(
        again.assessments.map((x) => x.assessment),
        detail.assessments.map((x) => x.assessment),
      );
    });
  },
);

describe(
  "the Northstar commitment on Managed FeltDB, through the deployed runtime",
  { skip: needsAppBoundry || needsManagedFeltDB, timeout: 1_800_000 },
  () => {
    let work;
    let org;
    let managed;
    let d;
    const tokens = {};
    const call = (application, person, fn, args = {}) =>
      d.call(tokens[application], fn, { ...args, assertion: org.assertion(application, person) });
    const c = commitmentsOf(call);

    before(async () => {
      work = scratch("eve-commitments-managed-");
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
          ...capabilities.flatMap((x) => ["--capability", x]),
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

    it("tracks the Northstar delivery through an owner change, a blocked dependency, overdue and fulfillment, across applications and a SIGKILL", async () => {
      const subject = "commitment:atlas-northstar-delivery";
      await c.accepted({
        commitment: "commitment:atlas-sso",
        outcome: "SSO for Atlas",
        beneficiary: "project:atlas",
        owner: "person:carol",
        due: days(30),
      });
      const steps = {};
      const proposal = {
        commitment: subject,
        outcome: "Deliver the Atlas integration to Northstar",
        beneficiary: "customer:northstar",
        project: "project:atlas",
        owner: "person:alice",
        due: soon(45_000),
        dependsOn: ["commitment:atlas-sso"],
        source: { kind: "contract", ref: "northstar/sow-2026" },
        key: "northstar-delivery",
      };
      steps[1] = ok(await call("meetings", "user:alice", "commitment:propose", proposal));
      assert.deepEqual(
        ok(await call("meetings", "user:alice", "commitment:propose", proposal)),
        steps[1],
        "a duplicate delivery is applied once",
      );
      ok(
        await c.bob("commitment:accept", {
          commitment: subject,
          reason: "Northstar countersigned the SOW",
          key: "accept-northstar",
        }),
      );
      let got = await c.get("crm", "user:erin", subject);
      assert.equal(got.lifecycle, "accepted");
      assert.equal(got.owner, "person:alice");
      assert.equal(got.health, "on-track");
      const owner = got.claims.find((x) => x.attribute === "owner");
      assert.equal(owner.provenance.application, "meetings");
      assert.equal(owner.confirmation.by.id, "user:bob");

      const released = ok(
        await call("notes", "user:dana", "commitment:release", {
          commitment: subject,
          owner: "person:alice",
          reason: "Alice left the Atlas team",
          source: { kind: "hr-system", ref: "hr/transfer-311" },
        }),
      );
      const history = ok(
        await call("crm", "user:erin", "knowledge:history", { claim: owner.claim }),
      );
      assert.ok(history.events.some((e) => e.type === "ended"));
      const impact = ok(
        await call("crm", "user:erin", "knowledge:assessment", {
          assessment: released.change.assessment,
        }),
      );
      assert.ok(impact.proposals.some((p) => p.action === "assign-owner" && p.executed === false));
      got = await c.get("crm", "user:erin", subject);
      assert.equal(got.lifecycle, "accepted");
      assert.equal(got.health, "at-risk");
      assert.ok(got.recommendations.some((r) => r.action === "assign-owner"));

      refused(
        await call("planner", "user:dana", "commitment:assign", {
          commitment: subject,
          owner: "person:dana",
          reason: "me",
        }),
        "DELEGATION_DENIED",
      );
      const assigned = ok(
        await c.bob("commitment:assign", {
          commitment: subject,
          owner: "person:carol",
          reason: "Carol takes delivery",
          source: { kind: "decision", ref: "atlas/staffing-4" },
        }),
      );
      got = await c.get("crm", "user:erin", subject);
      assert.equal(got.owner, "person:carol");
      const carol = got.claims.find((x) => x.claim === assigned.claim);
      assert.equal(carol.confirmation.by.id, "user:bob");
      assert.equal(carol.provenance.application, "planner");

      ok(
        await call("meetings", "user:alice", "commitment:block", {
          commitment: "commitment:atlas-sso",
          reason: "the identity vendor has not signed",
        }),
      );
      got = await c.get("crm", "user:erin", subject);
      assert.equal(got.health, "blocked");
      assert.deepEqual(got.reasons.find((r) => r.kind === "dependency-blocked").path, [
        subject,
        "commitment:atlas-sso",
      ]);

      await sleep(Math.max(0, Date.parse(proposal.due) - Date.now() + 500));
      const overdue = ok(
        await call("notes", "user:dana", "commitment:review", { commitment: subject }),
      );
      assert.equal(overdue.health, "overdue");

      const evidence = ok(
        await call("notes", "user:dana", "commitment:evidence", {
          commitment: subject,
          evidence: { kind: "customer-acceptance", ref: "northstar/acceptance-2" },
        }),
      );
      const fulfilled = ok(
        await c.bob("commitment:fulfill", {
          commitment: subject,
          evidence: evidence.claim,
          reason: "Northstar accepted the integration",
        }),
      );
      assert.deepEqual(fulfilled.health.superseded, [overdue.assessment]);

      const seen = await c.get("crm", "user:erin", subject);
      assert.equal(seen.lifecycle, "fulfilled");
      assert.ok(
        seen.assessments.some(
          (x) =>
            x.assessment === overdue.assessment &&
            x.trigger.next.value === "overdue" &&
            x.status === "superseded",
        ),
      );

      await d.kill();
      await d.start();

      const after = await c.get("crm", "user:erin", subject);
      assert.deepEqual(after.claims, seen.claims);
      assert.deepEqual(after.history, seen.history);
      assert.deepEqual(
        after.assessments.map((x) => [x.assessment, x.status]),
        seen.assessments.map((x) => [x.assessment, x.status]),
      );
      assert.equal(after.owner, "person:carol");
      assert.equal(after.lifecycle, "fulfilled");
      const exported = await d.export();
      assert.ok(
        exported
          .records("knowledge_claims")
          .some((x) => x.id === evidence.claim && x.attribute === "evidence"),
      );
      assert.ok(
        exported
          .records("knowledge_assessments")
          .some((x) => x.id === overdue.assessment && x.status === "superseded"),
      );
    });
  },
);
