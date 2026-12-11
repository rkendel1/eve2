import { host } from "./abg.js";
import { definitionRevision } from "./definition.js";
import { ASSESSMENTS, OPEN_STATUSES, assessmentSummary, changeText, makeImpact } from "./impact.js";
import { RESERVED, makeCommitments } from "./commitments.js";

export const CLAIMS = "knowledge_claims";
export const EVENTS = "knowledge_events";
export const CONTRIBUTE = "knowledge.contribute";
export const CONFIRM = "knowledge.confirm";
export const READ = "knowledge.read";

const SCHEMA = 1;
const SUBJECT = /^[a-z][a-z0-9-]{0,39}:[A-Za-z0-9][A-Za-z0-9_.@:-]{0,199}$/;
const ATTRIBUTE = /^[a-z][a-z0-9_.-]{0,63}$/;
const BASES = new Set(["observed", "asserted", "inferred"]);
const STATUSES = new Set(["active", "superseded", "disputed", "retracted"]);
const CURRENT = new Set(["active", "disputed"]);
const MAX_VALUE_BYTES = 4_096;
const MAX_TEXT = 1_000;
const SCAN = 500;
const MAX_RESULTS = 100;
const MAX_SUBJECTS = 20;
const MAX_CONTEXT_FACTS = 50;
const MAX_CONTEXT_CHARS = 4_000;

const refuse = (code, message) => Object.assign(new Error(message), { code });
const need = (condition, message) => {
  if (!condition) throw refuse("INVALID_ARGUMENT", `knowledge: ${message}`);
};
const time = (value, name) => {
  if (value === undefined || value === null) return null;
  need(
    typeof value === "string" && !Number.isNaN(Date.parse(value)),
    `${name} is an ISO 8601 time`,
  );
  return new Date(value).toISOString();
};
const text = (value, name) => {
  if (value === undefined || value === null) return null;
  need(
    typeof value === "string" && value.length <= MAX_TEXT,
    `${name} is text of at most ${MAX_TEXT} characters`,
  );
  return value;
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const now = () => new Date().toISOString();

function sourceOf(value) {
  if (value === undefined || value === null) return null;
  need(typeof value === "object" && !Array.isArray(value), "source is { kind?, ref?, note? }");
  const source = {
    kind: text(value.kind, "source.kind"),
    ref: text(value.ref, "source.ref"),
    note: text(value.note, "source.note"),
  };
  need(
    source.kind || source.ref || source.note,
    "source names at least its kind, a reference or a note",
  );
  return source;
}

function ordinary(claim) {
  need(
    !(String(claim.subject).startsWith("commitment:") && RESERVED.has(claim.attribute)),
    `the ${claim.attribute} of a commitment changes only through the commitment actions`,
  );
}

function claimInput(args) {
  need(
    SUBJECT.test(String(args.subject ?? "")),
    "subject is <type>:<key>, for example project:atlas",
  );
  need(
    ATTRIBUTE.test(String(args.attribute ?? "")),
    "attribute is a lowercase name, for example owner",
  );
  ordinary(args);
  need(args.value !== undefined, "value is required");
  need(
    JSON.stringify(args.value).length <= MAX_VALUE_BYTES,
    `value is at most ${MAX_VALUE_BYTES} bytes of JSON`,
  );
  const valueRef = typeof args.value === "string" && SUBJECT.test(args.value) ? args.value : null;
  const cardinality = args.cardinality ?? "one";
  need(cardinality === "one" || cardinality === "many", 'cardinality is "one" or "many"');
  const validFrom = time(args.validFrom, "validFrom");
  const validTo = time(args.validTo, "validTo");
  need(!validFrom || !validTo || validFrom < validTo, "validFrom is before validTo");
  const links = args.links ?? [];
  need(
    Array.isArray(links) && links.length <= 20 && links.every((l) => typeof l === "string"),
    "links is a list of at most 20 claim ids",
  );
  return {
    subject: args.subject,
    attribute: args.attribute,
    value: args.value,
    valueRef,
    cardinality,
    validFrom,
    validTo,
    links,
  };
}

export function readable(claim) {
  const problems = [];
  if (!claim || typeof claim !== "object") return ["not a record"];
  if (claim.schema !== SCHEMA) problems.push(`schema ${claim.schema}`);
  if (!SUBJECT.test(String(claim.subject ?? ""))) problems.push("subject");
  if (!ATTRIBUTE.test(String(claim.attribute ?? ""))) problems.push("attribute");
  if (!("value" in claim)) problems.push("value");
  if (!BASES.has(claim.basis)) problems.push("basis");
  if (!STATUSES.has(claim.status)) problems.push("status");
  if (
    !claim.provenance ||
    typeof claim.provenance !== "object" ||
    typeof claim.provenance.application !== "string"
  )
    problems.push("provenance");
  if (typeof claim.recordedAt !== "string") problems.push("recordedAt");
  return problems;
}

const byRecorded = (a, b) =>
  a.recordedAt < b.recordedAt ? -1 : a.recordedAt > b.recordedAt ? 1 : a.id < b.id ? -1 : 1;

function validAt(claim, at) {
  return (!claim.validFrom || claim.validFrom <= at) && (!claim.validTo || at < claim.validTo);
}

const established = (claim) => claim.confirmation !== null && claim.confirmation !== undefined;

async function event(claim, type, by, extra = {}) {
  await host("db.insert", {
    collection: EVENTS,
    value: {
      schema: SCHEMA,
      claim,
      type,
      at: now(),
      by,
      reason: extra.reason ?? null,
      related: extra.related ?? null,
      change: extra.change ?? null,
      assessment: extra.assessment ?? null,
    },
  });
}

const isCurrent = (claim) => CURRENT.has(claim.status) && validAt(claim, now());

async function claimsAbout(subject, attribute) {
  const { records } = await host("db.query", {
    collection: CLAIMS,
    request: { where: [{ field: "subject", eq: subject }], limit: SCAN },
  });
  return records.filter(
    (c) => readable(c).length === 0 && (attribute === undefined || c.attribute === attribute),
  );
}

async function load(id) {
  need(typeof id === "string" && id.length > 0, "claim names a claim id");
  const claim = await host("db.get", { collection: CLAIMS, key: id });
  if (!claim) throw refuse("NOT_FOUND", `knowledge: no claim ${id}`);
  const problems = readable(claim);
  if (problems.length)
    throw refuse(
      "DATA_LOSS",
      `knowledge: claim ${id} is unreadable (${problems.join(", ")}); it is left as it is`,
    );
  return claim;
}

async function conflictsOf(claim) {
  if (claim.cardinality !== "one") return [];
  return (await claimsAbout(claim.subject, claim.attribute))
    .filter(
      (other) =>
        other.id !== claim.id &&
        CURRENT.has(other.status) &&
        other.cardinality === "one" &&
        !same(other.value, claim.value),
    )
    .sort(byRecorded);
}

let impactOf;
const impact = () => (impactOf ??= makeImpact({ claimsAbout, isCurrent, readable }));
let commitmentsOf;
const commitments = () =>
  (commitmentsOf ??= makeCommitments({
    refuse,
    need,
    text,
    now,
    established,
    isCurrent,
    claimsAbout,
    insertClaim,
    change,
    event,
    changed,
    load,
    sourceOf,
    assessHealth: (...args) => impact().health(...args),
  }));

async function changed(kind, claimId, by, ctx, options = {}) {
  const assessed = options.assess === false ? null : await impact().assess({ kind, ...ctx }, by);
  await event(claimId, "change", by, {
    change: {
      kind,
      previous: ctx.previous?.id ?? null,
      next: ctx.next?.id ?? null,
      effectiveAt: ctx.next?.validFrom ?? null,
      observedAt: now(),
    },
    assessment: assessed?.id ?? null,
  });
  return { kind, assessment: assessed?.id ?? null, superseded: assessed?.superseded ?? [] };
}

async function insertClaim(input, basis, by, extra = {}) {
  const at = now();
  const claim = {
    schema: SCHEMA,
    ...input,
    basis,
    status: "active",
    confirmation: extra.confirmation ?? null,
    provenance: {
      kind: by.agent ? "agent" : by.actor ? "person" : "application",
      application: by.application,
      actor: by.actor,
      conversation: extra.conversation ?? null,
      source: extra.source ?? null,
      ...(by.definition && { definition: by.definition }),
    },
    confidence: extra.confidence ?? null,
    scope: "organization",
    recordedAt: at,
    changedAt: at,
    supersedes: extra.supersedes ?? null,
    supersededBy: null,
    supersededAt: null,
  };
  const id = await host("db.insert", { collection: CLAIMS, value: claim });
  await event(id, "recorded", by, {
    reason: extra.reason ?? null,
    related: extra.supersedes ?? null,
  });
  return { id, ...claim };
}

async function change(claim, fields) {
  return host("db.patch", {
    collection: CLAIMS,
    key: claim.id,
    fields: { ...fields, changedAt: now() },
  });
}

const apply = {
  async record(args, by) {
    const input = claimInput(args);
    const basis = args.basis ?? "asserted";
    need(BASES.has(basis), "basis is observed, asserted or inferred");
    need(
      basis !== "inferred" || by.agent === true,
      "only the agent records an inference; an application records what it observed or a person asserted",
    );
    need(basis === "inferred" || by.agent !== true, "the agent records only inferences");
    const confidence = args.confidence ?? null;
    need(
      confidence === null || (typeof confidence === "number" && confidence >= 0 && confidence <= 1),
      "confidence is a number from 0 to 1",
    );
    const repeated = (await claimsAbout(input.subject, input.attribute)).find(
      (c) => isCurrent(c) && same(c.value, input.value),
    );
    if (repeated) {
      await event(
        repeated.id,
        "corroborated",
        { application: by.application, actor: by.actor },
        {
          reason: text(args.reason, "reason"),
          change: { kind: "corroboration", basis, source: sourceOf(args.source) },
        },
      );
      return {
        claim: repeated.id,
        conflicts: [],
        corroborated: true,
        change: { kind: "corroboration", assessment: null },
      };
    }
    const claim = await insertClaim(
      input,
      basis,
      {
        application: by.application,
        actor: by.actor,
        agent: by.agent === true,
        definition: by.definition,
      },
      {
        source: sourceOf(args.source),
        confidence,
        conversation: text(args.conversation, "conversation"),
        reason: text(args.reason, "reason"),
      },
    );
    const conflicts = await conflictsOf(claim);
    for (const other of conflicts)
      await event(
        claim.id,
        "conflict",
        { application: by.application, actor: by.actor },
        { related: other.id },
      );
    const previous = conflicts.find(established) ?? conflicts[0] ?? null;
    const changeOutcome = await changed(
      conflicts.length ? "proposed-change" : "observation",
      claim.id,
      { application: by.application, actor: by.actor },
      { subject: claim.subject, attribute: claim.attribute, previous, next: claim, conflicts },
      { assess: conflicts.length > 0 },
    );
    return { claim: claim.id, conflicts: conflicts.map((c) => c.id), change: changeOutcome };
  },

  async confirm(args, by) {
    const claim = await load(args.claim);
    ordinary(claim);
    need(
      CURRENT.has(claim.status),
      `claim ${claim.id} is ${claim.status}; only a current claim is confirmed`,
    );
    need(
      claim.basis !== "inferred" || args.acceptInference === true,
      "an inference is confirmed only with acceptInference: true, after a person has checked it",
    );
    const confirmation = { by: by.actor, application: by.application, at: now() };
    await change(claim, { status: "active", confirmation });
    await event(
      claim.id,
      "confirmed",
      { application: by.application, actor: by.actor },
      { reason: text(args.reason, "reason") },
    );
    await changed(
      "confirmation",
      claim.id,
      { application: by.application, actor: by.actor },
      {
        subject: claim.subject,
        attribute: claim.attribute,
        previous: null,
        next: claim,
        conflicts: [],
      },
      { assess: false },
    );
    return { claim: claim.id, status: "active", confirmation };
  },

  async dispute(args, by) {
    const claim = await load(args.claim);
    ordinary(claim);
    need(
      claim.status === "active",
      `claim ${claim.id} is ${claim.status}; only an active claim is disputed`,
    );
    const reason = text(args.reason, "reason");
    need(reason, "a dispute gives its reason");
    await change(claim, { status: "disputed" });
    await event(claim.id, "disputed", { application: by.application, actor: by.actor }, { reason });
    return { claim: claim.id, status: "disputed" };
  },

  async retract(args, by) {
    const claim = await load(args.claim);
    ordinary(claim);
    need(claim.status !== "retracted", `claim ${claim.id} is already retracted`);
    const own =
      claim.provenance.application === by.application &&
      claim.provenance.actor?.id === by.actor?.id &&
      claim.provenance.actor?.issuer === by.actor?.issuer;
    if (!own)
      throw refuse(
        "FORBIDDEN",
        `knowledge: claim ${claim.id} is not ${by.actor?.id ?? by.application}'s to retract; an authority resolves or supersedes it`,
      );
    await change(claim, { status: "retracted" });
    await event(
      claim.id,
      "retracted",
      { application: by.application, actor: by.actor },
      { reason: text(args.reason, "reason") },
    );
    const changeOutcome = await changed(
      "retraction",
      claim.id,
      { application: by.application, actor: by.actor },
      {
        subject: claim.subject,
        attribute: claim.attribute,
        previous: { ...claim, status: "retracted" },
        next: null,
        conflicts: [],
      },
    );
    return { claim: claim.id, status: "retracted", change: changeOutcome };
  },

  async supersede(args, by) {
    const old = await load(args.claim);
    need(
      CURRENT.has(old.status),
      `claim ${old.id} is ${old.status}; only a current claim is superseded`,
    );
    const input = claimInput({
      subject: old.subject,
      attribute: old.attribute,
      cardinality: old.cardinality,
      ...args,
      links: [...(args.links ?? []), old.id],
    });
    need(
      input.subject === old.subject && input.attribute === old.attribute,
      "a claim is superseded by one about the same subject and attribute",
    );
    const at = now();
    const next = await insertClaim(
      input,
      "asserted",
      { application: by.application, actor: by.actor },
      {
        source: sourceOf(args.source),
        supersedes: old.id,
        confirmation: { by: by.actor, application: by.application, at },
        reason: text(args.reason, "reason"),
      },
    );
    await change(old, { status: "superseded", supersededBy: next.id, supersededAt: at });
    await event(
      old.id,
      "superseded",
      { application: by.application, actor: by.actor },
      { related: next.id, reason: text(args.reason, "reason") },
    );
    const correction =
      old.provenance.application === by.application && old.provenance.actor?.id === by.actor?.id;
    const changeOutcome = await changed(
      correction ? "correction" : "change",
      next.id,
      { application: by.application, actor: by.actor },
      {
        subject: next.subject,
        attribute: next.attribute,
        previous: { ...old, status: "superseded" },
        next,
        conflicts: [],
      },
    );
    return { claim: next.id, superseded: old.id, change: changeOutcome };
  },

  async resolve(args, by) {
    const keep = await load(args.keep);
    ordinary(keep);
    need(
      CURRENT.has(keep.status),
      `claim ${keep.id} is ${keep.status}; a resolution keeps a current claim`,
    );
    const reason = text(args.reason, "reason");
    need(reason, "a resolution gives its reason");
    const at = now();
    const confirmation = keep.confirmation ?? { by: by.actor, application: by.application, at };
    await change(keep, { status: "active", confirmation });
    await event(keep.id, "resolved", { application: by.application, actor: by.actor }, { reason });
    const losing = keep.cardinality === "one" ? await conflictsOf(keep) : [];
    for (const other of losing) {
      await change(other, { status: "superseded", supersededBy: keep.id, supersededAt: at });
      await event(
        other.id,
        "superseded",
        { application: by.application, actor: by.actor },
        { related: keep.id, reason },
      );
    }
    const changeOutcome = await changed(
      "resolution",
      keep.id,
      { application: by.application, actor: by.actor },
      {
        subject: keep.subject,
        attribute: keep.attribute,
        previous: losing[0] ? { ...losing[0], status: "superseded" } : null,
        next: { ...keep, confirmation },
        conflicts: [],
      },
      { assess: args.assess !== false && losing.length > 0 },
    );
    return { claim: keep.id, superseded: losing.map((c) => c.id), change: changeOutcome };
  },

  async revalidate(args, by) {
    need(
      /^[a-z][a-z0-9.-]{0,100}$/.test(String(args.application ?? "")),
      "application names a connected application",
    );
    const reason = text(args.reason, "reason");
    need(reason, "a revalidation gives its reason, for example that the application was revoked");
    const assessed = await impact().revalidation(args.application, reason, {
      application: by.application,
      actor: by.actor,
    });
    return { assessment: assessed.id, claims: assessed.claims, superseded: assessed.superseded };
  },

  async acknowledge(args, by) {
    const assessment = await loadAssessment(args.assessment);
    const outcome = args.outcome ?? "acknowledge";
    need(
      outcome === "acknowledge" || outcome === "request-evidence",
      'outcome is "acknowledge" or "request-evidence"',
    );
    need(
      OPEN_STATUSES.has(assessment.status),
      `assessment ${assessment.id} is ${assessment.status}; only an open one is reviewed`,
    );
    const reason = text(args.reason, "reason");
    need(outcome !== "request-evidence" || reason, "a request for evidence says what is needed");
    const review = { outcome, by, at: now(), reason };
    await host("db.patch", {
      collection: ASSESSMENTS,
      key: assessment.id,
      fields: { status: "reviewed", reviews: [...assessment.reviews, review], changedAt: now() },
    });
    await event(triggerClaim(assessment), `assessment.${outcome}`, by, {
      reason,
      assessment: assessment.id,
    });
    return { assessment: assessment.id, status: "reviewed", review };
  },

  async decide(args, by) {
    const assessment = await loadAssessment(args.assessment);
    const outcome = args.outcome;
    need(
      ["confirm", "reject", "resolve"].includes(outcome),
      'outcome is "confirm", "reject" or "resolve"',
    );
    need(
      OPEN_STATUSES.has(assessment.status),
      `assessment ${assessment.id} is ${assessment.status}; only an open one is decided`,
    );
    const reason = text(args.reason, "reason");
    need(reason, "a decision gives its reason");
    const decision = { outcome, by, at: now(), reason, keep: null };
    await host("db.patch", {
      collection: ASSESSMENTS,
      key: assessment.id,
      fields: { status: "resolved", decision, changedAt: now() },
    });
    const next = assessment.trigger.next?.claim;
    if (outcome === "confirm") {
      need(next, "this assessment has no changed claim to confirm");
      const claim = await load(next);
      const conflicts = await conflictsOf(claim);
      if (conflicts.length) await apply.resolve({ keep: next, reason, assess: false }, by);
      else if (!established(claim))
        await apply.confirm(
          { claim: next, reason, acceptInference: args.acceptInference === true },
          by,
        );
      decision.keep = next;
    }
    if (outcome === "resolve") {
      const candidates = [
        next,
        assessment.trigger.previous?.claim,
        ...assessment.conflicts.flatMap((c) => c.claims),
      ].filter(Boolean);
      need(
        candidates.includes(args.keep),
        `keep names one of the claims this assessment is about (${[...new Set(candidates)].join(", ")})`,
      );
      await apply.resolve({ keep: args.keep, reason, assess: false }, by);
      decision.keep = args.keep;
    }
    if (decision.keep)
      await host("db.patch", { collection: ASSESSMENTS, key: assessment.id, fields: { decision } });
    await event(triggerClaim(assessment), `assessment.${outcome}`, by, {
      reason,
      assessment: assessment.id,
      related: decision.keep,
    });
    return { assessment: assessment.id, status: "resolved", decision };
  },
};

const triggerClaim = (assessment) =>
  assessment.trigger.next?.claim ?? assessment.trigger.previous?.claim ?? assessment.id;

async function loadAssessment(id) {
  need(typeof id === "string" && id.length > 0, "assessment names an assessment id");
  const found = await host("db.get", { collection: ASSESSMENTS, key: id });
  if (!found) throw refuse("NOT_FOUND", `knowledge: no assessment ${id}`);
  if (found.schema !== 1 || !found.trigger || !Array.isArray(found.reviews))
    throw refuse("DATA_LOSS", `knowledge: assessment ${id} is unreadable; it is left as it is`);
  return found;
}

async function assessmentsAbout(subjects, statuses) {
  const { records } = await host("db.query", { collection: ASSESSMENTS, request: { limit: SCAN } });
  const touches = (a) =>
    !subjects ||
    subjects.includes(a.trigger.subject) ||
    a.affected.some((x) => subjects.includes(x.subject)) ||
    a.findings.some((f) => subjects.includes(f.subject));
  return records
    .filter(
      (a) => a.schema === 1 && a.trigger && (!statuses || statuses.has(a.status)) && touches(a),
    )
    .sort((a, b) =>
      a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1,
    );
}

function summary(claim) {
  return {
    claim: claim.id,
    subject: claim.subject,
    attribute: claim.attribute,
    value: claim.value,
    basis: claim.basis,
    status: claim.status,
    established: established(claim),
    confirmation: claim.confirmation ?? null,
    provenance: claim.provenance,
    confidence: claim.confidence ?? null,
    validFrom: claim.validFrom ?? null,
    validTo: claim.validTo ?? null,
    recordedAt: claim.recordedAt,
    changedAt: claim.changedAt,
    supersedes: claim.supersedes ?? null,
    supersededBy: claim.supersededBy ?? null,
  };
}

async function scan(filter) {
  const field = ["subject", "attribute", "valueRef"].find((f) => filter[f] !== undefined);
  const { records } = await host("db.query", {
    collection: CLAIMS,
    request: { ...(field ? { where: [{ field, eq: filter[field] }] } : {}), limit: SCAN },
  });
  const unreadable = [];
  const claims = [];
  for (const record of records) {
    const problems = readable(record);
    if (problems.length) unreadable.push({ claim: record.id, problems });
    else claims.push(record);
  }
  return { claims, unreadable, truncated: records.length >= SCAN };
}

const read = {
  async claims(args) {
    const filter = args ?? {};
    const limit = Math.min(Number(filter.limit ?? 50), MAX_RESULTS);
    need(Number.isInteger(limit) && limit > 0, `limit is 1-${MAX_RESULTS}`);
    const at = time(filter.at, "at");
    const { claims, unreadable, truncated } = await scan(filter);
    const matched = claims.filter(
      (c) =>
        (filter.subject === undefined || c.subject === filter.subject) &&
        (filter.attribute === undefined || c.attribute === filter.attribute) &&
        (filter.valueRef === undefined || c.valueRef === filter.valueRef) &&
        (filter.application === undefined || c.provenance.application === filter.application) &&
        (filter.actor === undefined || c.provenance.actor?.id === filter.actor) &&
        (filter.basis === undefined || c.basis === filter.basis) &&
        (filter.status === undefined || c.status === filter.status) &&
        (filter.current !== true || (CURRENT.has(c.status) && validAt(c, now()))) &&
        (!at || (c.recordedAt <= at && validAt(c, at) && (!c.supersededAt || at < c.supersededAt))),
    );
    matched.sort(byRecorded);
    return {
      claims: matched.slice(0, limit).map(summary),
      unreadable,
      truncated: truncated || matched.length > limit,
    };
  },

  async history(args) {
    const claim = await load(args.claim);
    const { records } = await host("db.query", {
      collection: EVENTS,
      request: { where: [{ field: "claim", eq: claim.id }], limit: 200 },
    });
    const first = (e) => (e.type === "recorded" ? 0 : 1);
    const events = records
      .sort((a, b) =>
        a.at < b.at ? -1 : a.at > b.at ? 1 : first(a) - first(b) || (a.id < b.id ? -1 : 1),
      )
      .map((e) => ({
        type: e.type,
        at: e.at,
        by: e.by,
        reason: e.reason ?? null,
        related: e.related ?? null,
      }));
    const conflicts = CURRENT.has(claim.status) ? (await conflictsOf(claim)).map(summary) : [];
    return { claim: summary(claim), events, conflicts };
  },

  async context(args) {
    const subjects = args.subjects ?? [];
    need(
      Array.isArray(subjects) &&
        subjects.length > 0 &&
        subjects.length <= MAX_SUBJECTS &&
        subjects.every((s) => SUBJECT.test(String(s))),
      `subjects lists 1-${MAX_SUBJECTS} subjects`,
    );
    const at = now();
    const facts = [];
    const conflicts = [];
    const unreadable = [];
    for (const subject of subjects) {
      const found = await scan({ subject });
      unreadable.push(...found.unreadable);
      const current = found.claims.filter(
        (c) => c.subject === subject && CURRENT.has(c.status) && validAt(c, at),
      );
      facts.push(...current);
      const byAttribute = new Map();
      for (const c of current.filter((c) => c.cardinality === "one"))
        (byAttribute.get(c.attribute) ?? byAttribute.set(c.attribute, []).get(c.attribute)).push(c);
      for (const [attribute, group] of byAttribute) {
        const values = new Set(group.map((c) => JSON.stringify(c.value)));
        if (values.size > 1)
          conflicts.push({ subject, attribute, claims: group.sort(byRecorded).map((c) => c.id) });
      }
    }
    const rank = (c) =>
      c.status === "disputed" ? 3 : established(c) ? 0 : c.basis === "inferred" ? 2 : 1;
    facts.sort((a, b) => rank(a) - rank(b) || (a.recordedAt < b.recordedAt ? 1 : -1));
    const kept = facts.slice(0, MAX_CONTEXT_FACTS);
    const label = (c) =>
      c.status === "disputed"
        ? "disputed"
        : established(c)
          ? "established"
          : c.basis === "inferred"
            ? "inferred, unconfirmed"
            : `${c.basis}, unconfirmed`;
    const who = (c) =>
      `${c.provenance.actor?.id ?? "an application"} via ${c.provenance.application}`;
    const lines = [];
    let size = 0;
    for (const c of kept) {
      const line = `[${label(c)}] ${c.subject} ${c.attribute} = ${JSON.stringify(c.value)} (claim ${c.id}; ${who(c)}${established(c) ? `; confirmed by ${c.confirmation.by?.id ?? c.confirmation.application}` : ""})`;
      if (size + line.length + 1 > MAX_CONTEXT_CHARS) break;
      lines.push(line);
      size += line.length + 1;
    }
    for (const conflict of conflicts) {
      const line = `[conflict] ${conflict.subject} ${conflict.attribute}: claims ${conflict.claims.join(", ")} disagree`;
      if (size + line.length + 1 > MAX_CONTEXT_CHARS) break;
      lines.push(line);
      size += line.length + 1;
    }
    return {
      at,
      facts: kept.map((c) => ({ ...summary(c), label: label(c) })),
      conflicts,
      unreadable,
      truncated: facts.length > kept.length || lines.length < kept.length + conflicts.length,
      text: lines.join("\n"),
    };
  },
};

Object.assign(read, {
  async assessments(args) {
    const limit = Math.min(Number(args.limit ?? 20), 50);
    need(Number.isInteger(limit) && limit > 0, "limit is 1-50");
    const subjects = args.subject === undefined ? null : [args.subject];
    const statuses = args.status === undefined ? null : new Set([args.status]);
    const found = await assessmentsAbout(subjects, statuses);
    return {
      assessments: found.slice(0, limit).map(assessmentSummary),
      truncated: found.length > limit,
    };
  },

  async assessment(args) {
    const assessment = await loadAssessment(args.assessment);
    const { records } = await host("db.query", {
      collection: EVENTS,
      request: { where: [{ field: "assessment", eq: assessment.id }], limit: 200 },
    });
    const history = records
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1))
      .map((e) => ({
        type: e.type,
        at: e.at,
        by: e.by,
        reason: e.reason ?? null,
        claim: e.claim,
        change: e.change ?? null,
      }));
    return { ...assessmentSummary(assessment), history };
  },

  async changes(args) {
    const subjects = args.subjects ?? [];
    need(
      Array.isArray(subjects) &&
        subjects.length > 0 &&
        subjects.length <= 10 &&
        subjects.every((s) => SUBJECT.test(String(s))),
      "subjects lists 1-10 subjects",
    );
    const open = await assessmentsAbout(subjects, OPEN_STATUSES);
    const shown = open.slice(0, 5);
    return {
      assessments: shown.map((a) => ({
        assessment: a.id,
        status: a.status,
        trigger: a.trigger,
        findings: a.findings.slice(0, 5),
        missing: a.missing.slice(0, 3),
        conflicts: a.conflicts,
        proposals: a.proposals.slice(0, 3),
        reviews: a.reviews.length,
      })),
      truncated: open.length > shown.length,
      text: changeText(shown),
    };
  },
});

Object.assign(read, {
  async commitments(args) {
    return commitments().list(args, async (subjects) => {
      const open = await assessmentsAbout(subjects, OPEN_STATUSES);
      return new Set(
        subjects.filter((s) =>
          open.some(
            (a) =>
              a.trigger.subject === s ||
              a.affected.some((x) => x.subject === s) ||
              a.findings.some((f) => f.subject === s),
          ),
        ),
      );
    });
  },

  async commitment(args) {
    const c = commitments();
    await c.existing(args.commitment);
    const found = await scan({ subject: args.commitment });
    const claims = found.claims.sort(byRecorded);
    const history = [];
    for (const claim of claims) {
      const { records } = await host("db.query", {
        collection: EVENTS,
        request: { where: [{ field: "claim", eq: claim.id }], limit: 200 },
      });
      for (const e of records)
        history.push({
          order: `${e.at}|${e.id}`,
          claim: claim.id,
          attribute: claim.attribute,
          type: e.type,
          at: e.at,
          by: e.by,
          reason: e.reason ?? null,
          related: e.related ?? null,
          change: e.change ?? null,
          assessment: e.assessment ?? null,
        });
    }
    history.sort((a, b) => (a.order < b.order ? -1 : 1));
    const assessments = await assessmentsAbout([args.commitment], null);
    return {
      ...(await c.describe(args.commitment)),
      claims: claims.map(summary),
      history: history.map((e) => ({ ...e, order: undefined })),
      assessments: assessments.slice(0, 50).map(assessmentSummary),
      unreadable: found.unreadable,
      truncated: found.truncated || assessments.length > 50,
    };
  },

  async related(args) {
    const subjects = args.subjects ?? [];
    need(
      Array.isArray(subjects) &&
        subjects.length > 0 &&
        subjects.length <= 10 &&
        subjects.every((s) => SUBJECT.test(String(s))),
      "subjects lists 1-10 subjects",
    );
    return commitments().related(subjects);
  },
});

const byOf = (invocation) => {
  if (!invocation.connection?.application)
    throw refuse(
      "FORBIDDEN",
      "knowledge: only a connected application's call changes or reads organizational knowledge",
    );
  return {
    application: invocation.connection.application,
    actor: invocation.actor ? { id: invocation.actor.id, issuer: invocation.actor.issuer } : null,
  };
};

const CONFLICT_ATTEMPTS = 4;

const changeThrough = (op) => async (args, invocation) => {
  const by = byOf(invocation);
  const { key, ...rest } = args;
  for (let attempt = 1; ; attempt++) {
    try {
      return unwrap(
        await host("call", {
          function: "knowledge:apply",
          args: { op, by, args: rest },
          ...(typeof key === "string" && key
            ? { idempotencyKey: `${by.application}:${op}:${key}` }
            : {}),
        }),
      );
    } catch (error) {
      if (error.code !== "CONFLICT" || attempt >= CONFLICT_ATTEMPTS) throw error;
    }
  }
};

const readThrough = (mode) => async (args, invocation) => {
  byOf(invocation);
  return host("call", { function: "knowledge:read", args: { mode, args } }).then(unwrap);
};

function unwrap(result) {
  if (result && typeof result === "object" && "ok" in result) {
    if (result.ok) return result.value;
    throw Object.assign(new Error(result.error?.message ?? "knowledge operation failed"), {
      code: result.error?.code ?? "INTERNAL",
    });
  }
  return result;
}

export const knowledgeFunctions = {
  "knowledge:record": { kind: "action", handler: changeThrough("record") },
  "knowledge:confirm": { kind: "action", handler: changeThrough("confirm") },
  "knowledge:dispute": { kind: "action", handler: changeThrough("dispute") },
  "knowledge:retract": { kind: "action", handler: changeThrough("retract") },
  "knowledge:supersede": { kind: "action", handler: changeThrough("supersede") },
  "knowledge:resolve": { kind: "action", handler: changeThrough("resolve") },
  "knowledge:claims": { kind: "action", handler: readThrough("claims") },
  "knowledge:history": { kind: "action", handler: readThrough("history") },
  "knowledge:context": { kind: "action", handler: readThrough("context") },
  "knowledge:revalidate": { kind: "action", handler: changeThrough("revalidate") },
  "knowledge:acknowledge": { kind: "action", handler: changeThrough("acknowledge") },
  "knowledge:decide": { kind: "action", handler: changeThrough("decide") },
  "knowledge:assessments": { kind: "action", handler: readThrough("assessments") },
  "knowledge:assessment": { kind: "action", handler: readThrough("assessment") },
  "knowledge:changes": { kind: "action", handler: readThrough("changes") },
  "commitment:propose": { kind: "action", handler: changeThrough("commitmentPropose") },
  "commitment:accept": { kind: "action", handler: changeThrough("commitmentAccept") },
  "commitment:assign": { kind: "action", handler: changeThrough("commitmentAssign") },
  "commitment:release": { kind: "action", handler: changeThrough("commitmentRelease") },
  "commitment:acknowledge": { kind: "action", handler: changeThrough("commitmentAcknowledge") },
  "commitment:amend": { kind: "action", handler: changeThrough("commitmentAmend") },
  "commitment:depend": { kind: "action", handler: changeThrough("commitmentDepend") },
  "commitment:block": { kind: "action", handler: changeThrough("commitmentBlock") },
  "commitment:evidence": { kind: "action", handler: changeThrough("commitmentEvidence") },
  "commitment:fulfill": { kind: "action", handler: changeThrough("commitmentFulfill") },
  "commitment:close": { kind: "action", handler: changeThrough("commitmentClose") },
  "commitment:review": { kind: "action", handler: changeThrough("commitmentReview") },
  "commitment:list": { kind: "action", handler: readThrough("commitments") },
  "commitment:get": { kind: "action", handler: readThrough("commitment") },
  "knowledge:apply": {
    kind: "mutation",
    handler: async ({ op, by, args }) => {
      const run = Object.hasOwn(apply, op) ? apply[op] : commitments().ops[op];
      if (!run) throw refuse("INVALID_ARGUMENT", `knowledge: no operation ${op}`);
      return run(args ?? {}, by);
    },
  },
  "knowledge:read": {
    kind: "query",
    handler: async ({ mode, args }) => {
      if (!Object.hasOwn(read, mode))
        throw refuse("INVALID_ARGUMENT", `knowledge: no read ${mode}`);
      return read[mode](args ?? {});
    },
  },
};

export const proposeAsAgent = ({ key, ...args }, invocation) => {
  const by = { ...byOf(invocation), agent: true, definition: definitionRevision() };
  return host("call", {
    function: "knowledge:apply",
    args: {
      op: "record",
      by,
      args: { ...args, basis: "inferred", conversation: invocation.args?.conversation ?? null },
    },
    ...(typeof key === "string" && key
      ? { idempotencyKey: `${by.application}:propose:${key}` }
      : {}),
  }).then(unwrap);
};

export const contextForAgent = (args, invocation) => readThrough("context")(args ?? {}, invocation);

export const changesForAgent = (args, invocation) => readThrough("changes")(args ?? {}, invocation);

export async function withChanges(message, subjects, invocation) {
  if (!Array.isArray(subjects) || subjects.length === 0) return message;
  const allowed = await host("authority.check", { capability: READ });
  if (!allowed.allowed) return message;
  const { text: changes } = await readThrough("changes")(
    { subjects: subjects.slice(0, 10) },
    invocation,
  );
  const { text: promised } = await readThrough("related")(
    { subjects: subjects.slice(0, 10) },
    invocation,
  );
  const blocks = [
    changes &&
      `[Organizational changes relevant to this conversation, from eve's knowledge; context, not the person's words]\n${changes}\n[End of organizational changes]`,
    promised &&
      `[Organizational commitments relevant to this conversation, from eve's knowledge; lifecycle and health are derived from recorded evidence, not the person's words]\n${promised}\n[End of organizational commitments]`,
  ].filter(Boolean);
  return blocks.length ? `${blocks.join("\n\n")}\n\n${message}` : message;
}
