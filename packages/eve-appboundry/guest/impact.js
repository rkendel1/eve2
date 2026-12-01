import { host } from "./abg.js";

export const ASSESSMENTS = "knowledge_assessments";
export const OWNERSHIP = new Set(["owner", "responsible", "assignee"]);
export const DATED = new Set(["due", "delivery", "date", "deadline"]);
export const COMMITMENT_LINKS = ["project", "customer", "owner"];
export const MAX_DEPTH = 2;
export const MAX_NODES = 25;
export const MAX_FINDINGS = 50;
export const MAX_REVALIDATE = 50;
const SCAN = 500;
const MAX_CHANGE_CHARS = 2_000;
const MAX_CHANGES = 5;
const OPEN = new Set(["open", "reviewed"]);

const typeOf = (subject) => subject.slice(0, subject.indexOf(":"));
const established = (claim) => claim.confirmation !== null && claim.confirmation !== undefined;
const now = () => new Date().toISOString();

export function makeImpact({ claimsAbout, isCurrent, readable }) {
  async function referencing(subject) {
    const { records } = await host("db.query", {
      collection: "knowledge_claims",
      request: { where: [{ field: "valueRef", eq: subject }], limit: SCAN },
    });
    return records.filter((c) => readable(c).length === 0 && isCurrent(c));
  }

  async function edgesOf(subject) {
    const out = (await claimsAbout(subject)).filter((c) => c.valueRef && isCurrent(c));
    const incoming = await referencing(subject);
    return [
      ...out.map((c) => ({ claim: c, to: c.valueRef, direction: "out" })),
      ...incoming.map((c) => ({ claim: c, to: c.subject, direction: "in" })),
    ].sort((a, b) => (a.claim.id < b.claim.id ? -1 : 1));
  }

  const step = (edge, from) => ({
    claim: edge.claim.id,
    from,
    attribute: edge.claim.attribute,
    to: edge.to,
    direction: edge.direction,
    basis: edge.claim.basis,
    established: established(edge.claim),
  });

  async function traverse(starts, skip) {
    const reached = new Map();
    let frontier = starts.map((s) => ({ subject: s, path: [] }));
    for (const s of starts) reached.set(s, { subject: s, path: [], direct: true, start: true });
    for (let depth = 0; depth < MAX_DEPTH && frontier.length; depth++) {
      const next = [];
      for (const node of frontier) {
        for (const edge of await edgesOf(node.subject)) {
          if (skip.has(edge.claim.id) || reached.has(edge.to)) continue;
          if (reached.size >= MAX_NODES) return { reached, truncated: true };
          const path = [...node.path, step(edge, node.subject)];
          const entry = {
            subject: edge.to,
            path,
            direct: path.every((p) => p.established && p.basis !== "inferred"),
          };
          reached.set(edge.to, entry);
          next.push(entry);
        }
      }
      frontier = next;
    }
    return { reached, truncated: false };
  }

  async function ownershipRule(ctx, out) {
    if (!OWNERSHIP.has(ctx.attribute)) return;
    const from = ctx.previous?.valueRef ?? null;
    const currentOwners = (await claimsAbout(ctx.subject, ctx.attribute)).filter(isCurrent);
    const to = ctx.next && isCurrent(ctx.next) ? ctx.next.valueRef : null;
    out.findings.push({
      rule: "ownership",
      kind: "owner-changed",
      subject: ctx.subject,
      message: `${ctx.subject} ${ctx.attribute}: ${from ?? "nobody"} → ${to ?? "nobody"}${ctx.next && !established(ctx.next) ? " (not confirmed)" : ""}`,
      from,
      to,
    });
    if (!currentOwners.length) {
      out.missing.push({
        subject: ctx.subject,
        attribute: ctx.attribute,
        reason: `${ctx.subject} has no current ${ctx.attribute}`,
      });
      out.proposals.push({
        action: "assign-owner",
        target: ctx.subject,
        capability: "knowledge.confirm",
        rationale: `${ctx.subject} has no current ${ctx.attribute} after this change`,
      });
    }
    if (!from) return;
    for (const held of await referencing(from)) {
      if (
        !OWNERSHIP.has(held.attribute) ||
        held.subject === ctx.subject ||
        held.id === ctx.previous?.id
      )
        continue;
      const link = (await claimsAbout(held.subject)).find(
        (c) => isCurrent(c) && c.valueRef === ctx.subject,
      );
      if (!link) continue;
      out.findings.push({
        rule: "ownership",
        kind: "responsibility-with-previous-owner",
        subject: held.subject,
        claim: held.id,
        message: `${held.subject} is still ${held.attribute} ${from}, who no longer ${ctx.attribute === "owner" ? "owns" : "holds"} ${ctx.subject}`,
        path: [
          {
            claim: link.id,
            from: held.subject,
            attribute: link.attribute,
            to: ctx.subject,
            direction: "out",
            basis: link.basis,
            established: established(link),
          },
          {
            claim: held.id,
            from: held.subject,
            attribute: held.attribute,
            to: from,
            direction: "out",
            basis: held.basis,
            established: established(held),
          },
        ],
      });
      out.proposals.push({
        action: "reassign",
        target: held.subject,
        capability: "knowledge.confirm",
        rationale: `${held.subject} is ${held.attribute} ${from}; ${ctx.subject} is now ${to ? `${ctx.attribute} ${to}` : "without an owner"}`,
      });
    }
  }

  async function commitmentRule(ctx, out) {
    const commitment = typeOf(ctx.subject) === "commitment";
    if (!commitment && !DATED.has(ctx.attribute)) return;
    if (DATED.has(ctx.attribute))
      out.findings.push({
        rule: "commitment",
        kind: "date-changed",
        subject: ctx.subject,
        message: `${ctx.subject} ${ctx.attribute}: ${JSON.stringify(ctx.previous?.value ?? null)} → ${JSON.stringify(ctx.next && isCurrent(ctx.next) ? ctx.next.value : null)}`,
        from: ctx.previous?.value ?? null,
        to: ctx.next && isCurrent(ctx.next) ? ctx.next.value : null,
      });
    if (!commitment) return;
    const links = (await claimsAbout(ctx.subject)).filter((c) => isCurrent(c) && c.valueRef);
    for (const attribute of COMMITMENT_LINKS) {
      const found = links.filter((c) => c.attribute === attribute);
      if (!found.length)
        out.missing.push({
          subject: ctx.subject,
          attribute,
          reason: `the ${attribute} of ${ctx.subject} is not known`,
        });
      else if (!found.some(established))
        out.missing.push({
          subject: ctx.subject,
          attribute,
          reason: `the ${attribute} of ${ctx.subject} is recorded but not confirmed`,
        });
    }
    for (const link of links.filter(
      (c) => c.attribute === "project" || c.attribute === "customer",
    )) {
      for (const other of await referencing(link.valueRef)) {
        if (
          other.subject === ctx.subject ||
          typeOf(other.subject) !== "commitment" ||
          other.attribute !== link.attribute
        )
          continue;
        out.findings.push({
          rule: "commitment",
          kind: "related-commitment",
          subject: other.subject,
          claim: other.id,
          message: `${other.subject} is also a commitment of ${link.valueRef}`,
          path: [
            {
              claim: link.id,
              from: ctx.subject,
              attribute: link.attribute,
              to: link.valueRef,
              direction: "out",
              basis: link.basis,
              established: established(link),
            },
            {
              claim: other.id,
              from: link.valueRef,
              attribute: other.attribute,
              to: other.subject,
              direction: "in",
              basis: other.basis,
              established: established(other),
            },
          ],
        });
      }
    }
  }

  function conflictRule(ctx, out) {
    for (const other of ctx.conflicts) {
      out.conflicts.push({
        claims: [other.id, ctx.next.id],
        subject: ctx.subject,
        attribute: ctx.attribute,
        established: [established(other), established(ctx.next)],
      });
      if (established(other) && !established(ctx.next)) {
        out.findings.push({
          rule: "conflict",
          kind: "conflicts-with-established",
          subject: ctx.subject,
          claim: other.id,
          message: `new evidence (claim ${ctx.next.id}, ${JSON.stringify(ctx.next.value)}) disagrees with the confirmed ${ctx.subject} ${ctx.attribute} (claim ${other.id}, ${JSON.stringify(other.value)}); neither is chosen by recency`,
        });
        out.proposals.push({
          action: "confirm-or-reject-change",
          target: ctx.next.id,
          capability: "knowledge.confirm",
          rationale: `a person with authority decides whether ${JSON.stringify(ctx.next.value)} replaces ${JSON.stringify(other.value)}`,
        });
      }
    }
  }

  async function supersedeOpen(key, id) {
    const { records } = await host("db.query", {
      collection: ASSESSMENTS,
      request: { where: [{ field: "key", eq: key }], limit: 50 },
    });
    const replaced = [];
    for (const old of records.filter((a) => OPEN.has(a.status) && a.id !== id)) {
      await host("db.patch", {
        collection: ASSESSMENTS,
        key: old.id,
        fields: { status: "superseded", supersededBy: id, changedAt: now() },
      });
      replaced.push(old.id);
    }
    return replaced;
  }

  async function assess(ctx, by) {
    const out = { findings: [], missing: [], conflicts: [], proposals: [] };
    await ownershipRule(ctx, out);
    await commitmentRule(ctx, out);
    conflictRule(ctx, out);
    const starts = [ctx.subject, ...[ctx.previous?.valueRef, ctx.next?.valueRef].filter(Boolean)];
    const skip = new Set([ctx.previous?.id, ctx.next?.id].filter(Boolean));
    const { reached, truncated } = await traverse([...new Set(starts)], skip);
    const at = now();
    const assessment = {
      schema: 1,
      key: `${ctx.subject}|${ctx.attribute}`,
      trigger: {
        kind: ctx.kind,
        subject: ctx.subject,
        attribute: ctx.attribute,
        previous: ctx.previous
          ? {
              claim: ctx.previous.id,
              value: ctx.previous.value,
              established: established(ctx.previous),
            }
          : null,
        next: ctx.next
          ? {
              claim: ctx.next.id,
              value: ctx.next.value,
              established: established(ctx.next),
              status: ctx.next.status,
            }
          : null,
        by,
        effectiveAt: ctx.next?.validFrom ?? null,
        observedAt: at,
      },
      basis: "deterministic",
      rules: [...new Set(out.findings.map((f) => f.rule))].sort(),
      affected: [...reached.values()]
        .filter((r) => !r.start)
        .map(({ subject, path, direct }) => ({ subject, path, direct })),
      findings: out.findings.slice(0, MAX_FINDINGS),
      missing: out.missing,
      conflicts: out.conflicts,
      evidence: [ctx.previous, ctx.next, ...ctx.conflicts].filter(Boolean).map((c) => ({
        claim: c.id,
        basis: c.basis,
        established: established(c),
        provenance: c.provenance,
      })),
      proposals: out.proposals.map((p) => ({ ...p, executed: false })),
      truncated: truncated || out.findings.length > MAX_FINDINGS,
      status: "open",
      reviews: [],
      decision: null,
      createdAt: at,
      changedAt: at,
      supersededBy: null,
    };
    const id = await host("db.insert", { collection: ASSESSMENTS, value: assessment });
    const superseded = await supersedeOpen(assessment.key, id);
    return { id, superseded };
  }

  async function revalidation(application, reason, by) {
    const { records } = await host("db.query", {
      collection: "knowledge_claims",
      request: { limit: SCAN },
    });
    const from = records
      .filter((c) => readable(c).length === 0 && isCurrent(c))
      .filter(
        (c) =>
          c.provenance.application === application || c.confirmation?.application === application,
      )
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    const at = now();
    const assessment = {
      schema: 1,
      key: `source|${application}`,
      trigger: {
        kind: "source-revoked",
        subject: `application:${application}`,
        attribute: "source",
        previous: null,
        next: null,
        by,
        effectiveAt: null,
        observedAt: at,
        reason,
      },
      basis: "deterministic",
      rules: ["authority"],
      affected: [],
      findings: from.slice(0, MAX_REVALIDATE).map((c) => ({
        rule: "authority",
        kind: "needs-revalidation",
        subject: c.subject,
        claim: c.id,
        message: `${c.subject} ${c.attribute} = ${JSON.stringify(c.value)} came from ${application}${c.confirmation?.application === application ? " and was confirmed through it" : ""}; it is not invalidated, but needs another source or a person's confirmation`,
      })),
      missing: [],
      conflicts: [],
      evidence: [],
      proposals: from.slice(0, MAX_REVALIDATE).map((c) => ({
        action: "revalidate",
        target: c.id,
        capability: "knowledge.confirm",
        rationale: `its source ${application} is no longer trusted`,
        executed: false,
      })),
      truncated: from.length > MAX_REVALIDATE || records.length >= SCAN,
      status: "open",
      reviews: [],
      decision: null,
      createdAt: at,
      changedAt: at,
      supersededBy: null,
    };
    const id = await host("db.insert", { collection: ASSESSMENTS, value: assessment });
    const superseded = await supersedeOpen(assessment.key, id);
    return { id, superseded, claims: from.length };
  }

  async function health(h, proposals, by, why) {
    const key = `${h.commitment}|health`;
    const { records } = await host("db.query", {
      collection: ASSESSMENTS,
      request: { where: [{ field: "key", eq: key }], limit: 50 },
    });
    const last = records.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0] ?? null;
    const at = now();
    const assessment = {
      schema: 1,
      key,
      trigger: {
        kind: `health-${why}`,
        subject: h.commitment,
        attribute: "health",
        previous: last ? { claim: null, value: last.trigger.next.value, established: false } : null,
        next: {
          claim: null,
          value: h.health,
          lifecycleClaim: h.lifecycleClaim ?? null,
          established: false,
          status: h.lifecycle,
          lifecycle: h.lifecycle,
          owner: h.owner,
          due: h.due,
          at: h.at,
        },
        by,
        effectiveAt: null,
        observedAt: at,
      },
      basis: "deterministic",
      rules: ["health"],
      affected: [],
      findings: h.reasons.slice(0, MAX_FINDINGS).map((r) => ({
        rule: "health",
        kind: r.kind,
        subject: h.commitment,
        claim: r.claims[0] ?? null,
        claims: r.claims,
        message: r.message,
        ...(r.path ? { dependencyPath: r.path } : {}),
      })),
      missing: [],
      conflicts: [],
      evidence: [],
      proposals,
      truncated: h.reasons.length > MAX_FINDINGS,
      status: proposals.length ? "open" : "resolved",
      reviews: [],
      decision: null,
      createdAt: at,
      changedAt: at,
      supersededBy: null,
    };
    const id = await host("db.insert", { collection: ASSESSMENTS, value: assessment });
    const superseded = await supersedeOpen(key, id);
    return { id, superseded };
  }

  return { assess, revalidation, traverse, health };
}

export function assessmentSummary(a) {
  return {
    assessment: a.id,
    status: a.status,
    trigger: a.trigger,
    basis: a.basis,
    rules: a.rules,
    affected: a.affected,
    findings: a.findings,
    missing: a.missing,
    conflicts: a.conflicts,
    evidence: a.evidence,
    proposals: a.proposals,
    truncated: a.truncated,
    reviews: a.reviews,
    decision: a.decision,
    createdAt: a.createdAt,
    changedAt: a.changedAt,
    supersededBy: a.supersededBy ?? null,
  };
}

export function changeText(assessments) {
  const lines = [];
  let size = 0;
  for (const a of assessments.slice(0, MAX_CHANGES)) {
    const t = a.trigger;
    const head = `[assessment ${a.id}, ${a.status}${a.reviews.length ? ", acknowledged" : ""}] ${t.kind}: ${t.subject} ${t.attribute}${t.previous ? ` was ${JSON.stringify(t.previous.value)}${t.previous.established ? " (confirmed)" : ""}` : ""}${t.next ? `, now ${JSON.stringify(t.next.value)}${t.next.established ? " (confirmed)" : " (not confirmed)"}` : ""}`;
    const details = [
      ...a.findings.slice(0, 5).map((f) => `  - ${f.message}`),
      ...a.missing.slice(0, 3).map((m) => `  - unknown: ${m.reason}`),
      ...a.proposals
        .slice(0, 3)
        .map((p) => `  - proposed, not done: ${p.action} ${p.target} (needs ${p.capability})`),
    ];
    for (const line of [head, ...details]) {
      if (size + line.length + 1 > MAX_CHANGE_CHARS) return lines.join("\n");
      lines.push(line);
      size += line.length + 1;
    }
  }
  return lines.join("\n");
}

export const OPEN_STATUSES = OPEN;
