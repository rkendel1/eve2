import { host } from "./abg.js";

export const RESERVED = new Set([
  "lifecycle",
  "fulfilled-by",
  "superseded-by",
  "owner-acknowledged",
]);
const CLOSED = new Set(["fulfilled", "breached", "cancelled", "superseded"]);
const NEXT = {
  proposed: new Set(["accepted", "cancelled", "superseded"]),
  accepted: new Set(["fulfilled", "breached", "cancelled", "superseded"]),
  breached: new Set(["fulfilled"]),
  fulfilled: new Set(),
  cancelled: new Set(),
  superseded: new Set(),
};
const TERMS = new Set(["outcome", "project", "customer", "beneficiary", "due", "target"]);
const DATED = new Set(["due", "target"]);
const KEY = /^commitment:[A-Za-z0-9][A-Za-z0-9_.@:-]{0,199}$/;
const REF = /^[a-z][a-z0-9-]{0,39}:[A-Za-z0-9][A-Za-z0-9_.@:-]{0,199}$/;
const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z)?$/;
const AT_RISK_DAYS = 7;
const DAY = 86_400_000;
const RECENT_DAYS = 30;
const MAX_DEPTH = 3;
const MAX_LIST = 100;
const MAX_ITEMS = 20;
const MAX_CONTEXT = 5;
const MAX_CONTEXT_CHARS = 2_000;
const SCAN = 500;

const dueAt = (value) => Date.parse(value.length === 10 ? `${value}T23:59:59.999Z` : value);
const newest = (a, b) =>
  a.recordedAt < b.recordedAt ? 1 : a.recordedAt > b.recordedAt ? -1 : a.id < b.id ? 1 : -1;

export function makeCommitments(k) {
  const {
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
  } = k;

  const holds = (c, at) => c.status === "active" && isCurrent(c) && (!c.validTo || at < c.validTo);
  const commitmentKey = (value, name = "commitment") => {
    need(
      KEY.test(String(value ?? "")),
      `${name} is commitment:<key>, for example commitment:northstar-delivery`,
    );
    return value;
  };
  const date = (value, name) =>
    need(
      DATE.test(String(value)) && !Number.isNaN(dueAt(String(value))),
      `${name} is a date (YYYY-MM-DD) or an ISO time in UTC`,
    );
  const confirmationOf = (by) => ({ by: by.actor, application: by.application, at: now() });
  const who = (by) => ({ application: by.application, actor: by.actor });

  async function lifecycleOf(subject) {
    return (
      (await claimsAbout(subject, "lifecycle"))
        .filter((c) => c.status === "active")
        .sort(newest)[0] ?? null
    );
  }

  async function existing(subject) {
    commitmentKey(subject);
    const lifecycle = await lifecycleOf(subject);
    if (!lifecycle)
      throw refuse("NOT_FOUND", `knowledge: ${subject} is not a commitment; propose it first`);
    return lifecycle;
  }

  const term = (subject, attribute, value, basis, by, extra = {}) =>
    insertClaim(
      {
        subject,
        attribute,
        value,
        valueRef: typeof value === "string" && REF.test(value) ? value : null,
        cardinality: extra.many ? "many" : "one",
        validFrom: null,
        validTo: null,
        links: extra.links ?? [],
      },
      basis,
      who(by),
      {
        confirmation: extra.confirmation ?? null,
        source: extra.source ?? null,
        reason: extra.reason ?? null,
        conversation: extra.conversation ?? null,
        supersedes: extra.supersedes ?? null,
      },
    );

  async function replace(previous, next, by, reason) {
    if (!previous) return;
    await change(previous, { status: "superseded", supersededBy: next.id, supersededAt: now() });
    await event(previous.id, "superseded", who(by), { related: next.id, reason });
  }

  async function move(subject, lifecycle, to, by, reason, extra = {}) {
    need(NEXT[lifecycle.value].has(to), `${subject} is ${lifecycle.value}; it cannot become ${to}`);
    const next = await term(subject, "lifecycle", to, "asserted", by, {
      confirmation: confirmationOf(by),
      reason,
      source: extra.source ?? null,
      supersedes: lifecycle.id,
      links: extra.links ?? [],
    });
    await replace(lifecycle, next, by, reason);
    const outcome = await changed(`commitment-${to}`, next.id, who(by), {
      subject,
      attribute: "lifecycle",
      previous: { ...lifecycle, status: "superseded" },
      next,
      conflicts: [],
    });
    return { claim: next.id, change: outcome };
  }

  async function setTerm(subject, attribute, value, by, reason, source) {
    const at = now();
    const previous =
      (await claimsAbout(subject, attribute)).filter((c) => holds(c, at)).sort(newest)[0] ?? null;
    need(
      !previous ||
        JSON.stringify(previous.value) !== JSON.stringify(value) ||
        !established(previous),
      `${subject} ${attribute} is already ${JSON.stringify(value)}`,
    );
    const next = await term(subject, attribute, value, "asserted", by, {
      confirmation: confirmationOf(by),
      reason,
      source,
      supersedes: previous?.id ?? null,
    });
    await replace(previous, next, by, reason);
    const outcome = await changed(
      attribute === "owner" ? "reassignment" : "amendment",
      next.id,
      who(by),
      {
        subject,
        attribute,
        previous: previous ? { ...previous, status: "superseded" } : null,
        next,
        conflicts: [],
      },
    );
    return { claim: next.id, previous: previous?.id ?? null, change: outcome };
  }

  const ops = {
    async commitmentPropose(args, by) {
      const subject = commitmentKey(args.commitment);
      need(
        !(await lifecycleOf(subject)),
        `${subject} already exists; amend it, or supersede it with a new commitment`,
      );
      const outcome = text(args.outcome, "outcome");
      need(outcome, "a commitment states its outcome: what is promised");
      need(
        REF.test(String(args.beneficiary ?? "")),
        "beneficiary is the <type>:<key> the promise is made to, for example customer:northstar",
      );
      need(
        args.project === undefined || REF.test(String(args.project)),
        "project is a <type>:<key>",
      );
      need(
        args.owner === undefined ||
          (REF.test(String(args.owner)) && args.owner.startsWith("person:")),
        "owner is a person:<key>",
      );
      if (args.due !== undefined) date(args.due, "due");
      if (args.target !== undefined) date(args.target, "target");
      const dependsOn = args.dependsOn ?? [];
      const conditions = args.conditions ?? [];
      const participants = args.participants ?? [];
      need(
        Array.isArray(dependsOn) && dependsOn.length <= MAX_ITEMS,
        `dependsOn lists at most ${MAX_ITEMS} commitments`,
      );
      need(
        Array.isArray(conditions) && conditions.length <= MAX_ITEMS,
        `conditions lists at most ${MAX_ITEMS} conditions`,
      );
      need(
        Array.isArray(participants) &&
          participants.length <= MAX_ITEMS &&
          participants.every((p) => REF.test(String(p))),
        `participants lists at most ${MAX_ITEMS} subjects`,
      );
      for (const on of dependsOn)
        need(commitmentKey(on, "dependsOn") !== subject, "a commitment does not depend on itself");
      const basis = args.basis ?? "asserted";
      need(
        basis === "asserted" || basis === "inferred",
        'basis is "asserted", or "inferred" for a commitment extracted from a conversation or a document',
      );
      const extra = {
        source: sourceOf(args.source),
        conversation: text(args.conversation, "conversation"),
        reason: text(args.reason, "reason"),
      };
      const lifecycle = await term(subject, "lifecycle", "proposed", basis, by, extra);
      await term(subject, "outcome", outcome, basis, by, extra);
      await term(
        subject,
        args.beneficiary.startsWith("customer:") ? "customer" : "beneficiary",
        args.beneficiary,
        basis,
        by,
        extra,
      );
      for (const attribute of ["project", "owner", "due", "target"])
        if (args[attribute] !== undefined)
          await term(subject, attribute, args[attribute], basis, by, extra);
      for (const on of dependsOn)
        await term(subject, "depends-on", on, basis, by, { ...extra, many: true });
      for (const condition of conditions)
        await term(subject, "condition", text(condition, "condition"), basis, by, {
          ...extra,
          many: true,
        });
      for (const participant of participants)
        await term(subject, "participant", participant, basis, by, { ...extra, many: true });
      await changed(
        "commitment-proposed",
        lifecycle.id,
        who(by),
        { subject, attribute: "lifecycle", previous: null, next: lifecycle, conflicts: [] },
        { assess: false },
      );
      return { commitment: subject, lifecycle: "proposed", claim: lifecycle.id, basis };
    },

    async commitmentAccept(args, by) {
      const subject = commitmentKey(args.commitment);
      const lifecycle = await existing(subject);
      need(
        lifecycle.value === "proposed",
        `${subject} is ${lifecycle.value}; only a proposed commitment is accepted`,
      );
      need(
        lifecycle.basis !== "inferred" || args.acceptInference === true,
        "a commitment extracted from a conversation or a document is accepted only with acceptInference: true, after a person has checked it",
      );
      const reason = text(args.reason, "reason");
      const confirmation = confirmationOf(by);
      const at = now();
      const confirmed = [];
      for (const c of await claimsAbout(subject)) {
        if (
          !holds(c, at) ||
          established(c) ||
          ["lifecycle", "target", "evidence", "blocked"].includes(c.attribute)
        )
          continue;
        await change(c, { confirmation });
        await event(c.id, "confirmed", who(by), { reason: reason ?? `accepted with ${subject}` });
        confirmed.push(c.id);
      }
      const moved = await move(subject, lifecycle, "accepted", by, reason, {
        source: sourceOf(args.source),
      });
      return { commitment: subject, lifecycle: "accepted", ...moved, confirmed };
    },

    async commitmentAssign(args, by) {
      const subject = commitmentKey(args.commitment);
      const lifecycle = await existing(subject);
      need(!CLOSED.has(lifecycle.value), `${subject} is ${lifecycle.value}; it takes no new owner`);
      need(
        REF.test(String(args.owner ?? "")) && args.owner.startsWith("person:"),
        "owner is a person:<key>",
      );
      const reason = text(args.reason, "reason");
      need(reason, "an assignment gives its reason");
      return {
        commitment: subject,
        owner: args.owner,
        ...(await setTerm(subject, "owner", args.owner, by, reason, sourceOf(args.source))),
      };
    },

    async commitmentRelease(args, by) {
      const subject = commitmentKey(args.commitment);
      const lifecycle = await existing(subject);
      need(!CLOSED.has(lifecycle.value), `${subject} is ${lifecycle.value}`);
      const at = now();
      const owner = (await claimsAbout(subject, "owner"))
        .filter((c) => holds(c, at))
        .sort(newest)[0];
      need(owner, `${subject} has no current owner to release`);
      need(
        args.owner === undefined || args.owner === owner.value,
        `${owner.value}, not ${args.owner}, is the owner of ${subject}`,
      );
      const reason = text(args.reason, "reason");
      need(reason, "a release says why the owner is no longer responsible");
      await change(owner, { validTo: at });
      await event(owner.id, "ended", who(by), {
        reason,
        change: { kind: "owner-released", source: sourceOf(args.source) },
      });
      const outcome = await changed("owner-released", owner.id, who(by), {
        subject,
        attribute: "owner",
        previous: { ...owner, validTo: at },
        next: null,
        conflicts: [],
      });
      return {
        commitment: subject,
        released: owner.value,
        claim: owner.id,
        validTo: at,
        change: outcome,
      };
    },

    async commitmentAcknowledge(args, by) {
      const subject = commitmentKey(args.commitment);
      const lifecycle = await existing(subject);
      need(
        lifecycle.value === "accepted",
        `${subject} is ${lifecycle.value}; only an accepted commitment's owner acknowledges it`,
      );
      const at = now();
      const owner = (await claimsAbout(subject, "owner")).find(
        (c) => holds(c, at) && established(c),
      );
      need(owner, `${subject} has no confirmed owner to acknowledge it`);
      const account = (await claimsAbout(owner.value, "account")).find(
        (c) => holds(c, at) && established(c),
      );
      if (!account || account.value !== by.actor?.id)
        throw refuse(
          "FORBIDDEN",
          `knowledge: only ${owner.value}, signed in with the account confirmed as ${owner.value} account, acknowledges ${owner.value}'s assignment`,
        );
      const claim = await term(subject, "owner-acknowledged", owner.value, "observed", by, {
        reason: text(args.reason, "reason"),
        links: [owner.id],
      });
      return { commitment: subject, acknowledged: owner.value, claim: claim.id };
    },

    async commitmentAmend(args, by) {
      const subject = commitmentKey(args.commitment);
      const lifecycle = await existing(subject);
      need(!CLOSED.has(lifecycle.value), `${subject} is ${lifecycle.value}; its terms are final`);
      need(
        TERMS.has(args.attribute),
        "attribute is outcome, project, customer, beneficiary, due or target; commitment:assign changes the owner",
      );
      if (DATED.has(args.attribute)) date(args.value, args.attribute);
      else if (args.attribute === "outcome")
        need(text(args.value, "value"), "value states the outcome");
      else need(REF.test(String(args.value ?? "")), `${args.attribute} is a <type>:<key>`);
      const reason = text(args.reason, "reason");
      need(reason, "an amendment gives its reason");
      return {
        commitment: subject,
        attribute: args.attribute,
        ...(await setTerm(subject, args.attribute, args.value, by, reason, sourceOf(args.source))),
      };
    },

    async commitmentDepend(args, by) {
      const subject = commitmentKey(args.commitment);
      const lifecycle = await existing(subject);
      need(!CLOSED.has(lifecycle.value), `${subject} is ${lifecycle.value}`);
      need(commitmentKey(args.on, "on") !== subject, "a commitment does not depend on itself");
      await existing(args.on);
      const at = now();
      need(
        !(await claimsAbout(subject, "depends-on")).some(
          (c) => holds(c, at) && c.value === args.on,
        ),
        `${subject} already depends on ${args.on}`,
      );
      const claim = await term(subject, "depends-on", args.on, "asserted", by, {
        many: true,
        reason: text(args.reason, "reason"),
        source: sourceOf(args.source),
      });
      const outcome = await changed("dependency", claim.id, who(by), {
        subject,
        attribute: "depends-on",
        previous: null,
        next: claim,
        conflicts: [],
      });
      return { commitment: subject, dependsOn: args.on, claim: claim.id, change: outcome };
    },

    async commitmentBlock(args, by) {
      const subject = commitmentKey(args.commitment);
      const lifecycle = await existing(subject);
      need(!CLOSED.has(lifecycle.value), `${subject} is ${lifecycle.value}`);
      const reason = text(args.reason, "reason");
      need(reason, "a block says what blocks the commitment");
      const claim = await term(subject, "blocked", reason, "observed", by, {
        many: true,
        source: sourceOf(args.source),
      });
      const outcome = await changed("blocked", claim.id, who(by), {
        subject,
        attribute: "blocked",
        previous: null,
        next: claim,
        conflicts: [],
      });
      return { commitment: subject, claim: claim.id, change: outcome };
    },

    async commitmentEvidence(args, by) {
      const subject = commitmentKey(args.commitment);
      await existing(subject);
      need(!by.agent, "eve does not supply evidence; an application or a person observed it");
      const source = sourceOf(args.evidence);
      need(
        source,
        'evidence names its kind, a reference or a note, for example { kind: "customer-acceptance", ref: "northstar/signoff-17" }',
      );
      const claim = await term(subject, "evidence", source, "observed", by, {
        many: true,
        source,
        reason: text(args.reason, "reason"),
      });
      return { commitment: subject, claim: claim.id, fulfilled: false };
    },

    async commitmentFulfill(args, by) {
      const subject = commitmentKey(args.commitment);
      const lifecycle = await existing(subject);
      need(
        NEXT[lifecycle.value].has("fulfilled"),
        `${subject} is ${lifecycle.value}; only an accepted or breached commitment is fulfilled`,
      );
      const evidence = await load(args.evidence);
      need(
        evidence.subject === subject && evidence.attribute === "evidence",
        `evidence names an evidence claim of ${subject}`,
      );
      need(
        evidence.basis === "observed" && evidence.status === "active" && isCurrent(evidence),
        "a commitment is fulfilled on current, undisputed, observed evidence; an inference, a plan or a prediction fulfils nothing",
      );
      const reason = text(args.reason, "reason");
      need(reason, "a fulfillment says why the evidence shows the promised outcome");
      const claim = await term(subject, "fulfilled-by", evidence.id, "asserted", by, {
        confirmation: confirmationOf(by),
        reason,
        links: [evidence.id],
      });
      const moved = await move(subject, lifecycle, "fulfilled", by, reason, { links: [claim.id] });
      return {
        commitment: subject,
        lifecycle: "fulfilled",
        fulfilledBy: claim.id,
        evidence: evidence.id,
        ...moved,
        health: await recordHealth(subject, by, "fulfillment"),
      };
    },

    async commitmentClose(args, by) {
      const subject = commitmentKey(args.commitment);
      const lifecycle = await existing(subject);
      need(
        ["breached", "cancelled", "superseded"].includes(args.outcome),
        'outcome is "breached", "cancelled" or "superseded"',
      );
      const reason = text(args.reason, "reason");
      need(reason, `a ${args.outcome} commitment gives its reason`);
      need(
        NEXT[lifecycle.value].has(args.outcome),
        `${subject} is ${lifecycle.value}; it cannot become ${args.outcome}`,
      );
      const links = [];
      if (args.outcome === "superseded") {
        need(
          commitmentKey(args.by, "by") !== subject,
          "a commitment is superseded by another commitment",
        );
        await existing(args.by);
        links.push(
          (
            await term(subject, "superseded-by", args.by, "asserted", by, {
              confirmation: confirmationOf(by),
              reason,
            })
          ).id,
        );
      }
      const moved = await move(subject, lifecycle, args.outcome, by, reason, {
        source: sourceOf(args.source),
        links,
      });
      return { commitment: subject, lifecycle: args.outcome, ...moved };
    },

    async commitmentReview(args, by) {
      const subject = commitmentKey(args.commitment);
      await existing(subject);
      return recordHealth(subject, by, "review");
    },
  };

  async function health(subject, at = now(), depth = 0, seen = new Set()) {
    const lifecycle = await lifecycleOf(subject);
    if (!lifecycle)
      return {
        commitment: subject,
        lifecycle: null,
        health: "unknown",
        at,
        owner: null,
        due: null,
        reasons: [
          {
            kind: "not-a-commitment",
            message: `${subject} is not a commitment eve knows`,
            claims: [],
          },
        ],
      };
    const all = await claimsAbout(subject);
    const claims = all.filter((c) => isCurrent(c));
    const valid = claims.filter((c) => holds(c, at));
    const pick = (attribute, list = valid) =>
      list.filter((c) => c.attribute === attribute).sort(newest);
    const owner = pick("owner").find(established) ?? null;
    const due = pick("due").find(established) ?? null;
    const reasons = [];
    const add = (kind, message, ids = [], path = null) =>
      reasons.push({ kind, message, claims: ids, ...(path ? { path } : {}) });
    const base = {
      commitment: subject,
      lifecycle: lifecycle.value,
      lifecycleClaim: lifecycle.id,
      at,
      owner: owner?.value ?? null,
      due: due?.value ?? null,
      reasons,
    };

    if (lifecycle.value === "proposed") {
      add(
        "awaiting-confirmation",
        `${subject} is proposed${lifecycle.basis === "inferred" ? " from a conversation or a document" : ""}; nobody with authority has accepted it`,
        [lifecycle.id],
      );
      return { ...base, health: "unknown" };
    }
    if (lifecycle.value === "fulfilled") {
      const fulfilledBy = pick("fulfilled-by", claims)[0];
      const evidence = fulfilledBy ? await load(fulfilledBy.value).catch(() => null) : null;
      add(
        "fulfilled",
        `${subject} was fulfilled on evidence claim ${fulfilledBy?.value ?? "unknown"}`,
        [lifecycle.id, fulfilledBy?.id].filter(Boolean),
      );
      const disputed = [fulfilledBy, evidence].filter((c) => c && c.status !== "active");
      for (const c of disputed)
        add(
          "fulfillment-disputed",
          `the fulfillment of ${subject} is in question: claim ${c.id} is ${c.status}`,
          [c.id],
        );
      return { ...base, health: "fulfilled", disputed: disputed.length > 0 };
    }
    if (CLOSED.has(lifecycle.value)) {
      add(lifecycle.value, `${subject} is ${lifecycle.value}`, [lifecycle.id]);
      return { ...base, health: null };
    }

    let overdue = false;
    let blocked = false;
    let atRisk = false;
    if (!owner) {
      const ended = pick("owner", all)
        .filter((c) => c.status === "active" && c.validTo && c.validTo <= at)
        .sort((a, b) => (a.validTo < b.validTo ? 1 : -1))[0];
      const unconfirmed = pick("owner").find((c) => !established(c));
      add(
        "unowned",
        ended
          ? `${ended.value} is no longer responsible for ${subject} (since ${ended.validTo}); it has no confirmed owner`
          : unconfirmed
            ? `${subject}'s owner ${unconfirmed.value} is not confirmed`
            : `${subject} has no confirmed owner`,
        [ended?.id ?? unconfirmed?.id].filter(Boolean),
      );
      atRisk = true;
    } else if (!pick("owner-acknowledged").some((c) => c.value === owner.value)) {
      add(
        "owner-not-acknowledged",
        `${owner.value} is assigned ${subject} but has not acknowledged it`,
        [owner.id],
      );
    }
    for (const block of pick("blocked")) {
      add("blocked", `${subject} is blocked: ${block.value}`, [block.id]);
      blocked = true;
    }
    if (depth < MAX_DEPTH)
      for (const dependency of pick("depends-on")) {
        if (seen.has(dependency.value) || dependency.value === subject) continue;
        const sub = await health(dependency.value, at, depth + 1, new Set([...seen, subject]));
        const path = [subject, ...(sub.path ?? [dependency.value])];
        const cause =
          sub.reasons.find((r) => r.kind === "blocked" || r.kind === "dependency-blocked") ??
          sub.reasons[0];
        if (
          sub.health === "blocked" ||
          sub.lifecycle === "breached" ||
          sub.lifecycle === "cancelled"
        ) {
          add(
            "dependency-blocked",
            `${subject} depends on ${path.slice(1).join(" → ")}, which is ${sub.health === "blocked" ? "blocked" : sub.lifecycle}${cause ? `: ${cause.message}` : ""}`,
            [dependency.id, ...(cause?.claims ?? [])],
            path,
          );
          blocked = true;
        } else if (
          sub.health === "overdue" ||
          sub.health === "at-risk" ||
          (sub.lifecycle !== "accepted" && sub.lifecycle !== "fulfilled")
        ) {
          add(
            "dependency-at-risk",
            `${subject} depends on ${dependency.value}, which is ${sub.lifecycle === "accepted" ? sub.health : (sub.lifecycle ?? "not a known commitment")}`,
            [dependency.id],
            path,
          );
          atRisk = true;
        }
      }
    if (!due) {
      const target = pick("target")[0] ?? pick("due").find((c) => !established(c));
      add(
        target ? "no-confirmed-date" : "no-due-date",
        target
          ? `${subject} has a target or unconfirmed date (${target.value}), not a confirmed due date`
          : `${subject} has no due date`,
        target ? [target.id] : [],
      );
    } else {
      const left = dueAt(due.value) - Date.parse(at);
      if (left < 0) {
        add("overdue", `${subject} was due ${due.value} and has no fulfillment`, [due.id]);
        overdue = true;
      } else if (left < AT_RISK_DAYS * DAY) {
        const conditions = pick("condition");
        const pending = reasons.filter((r) => r.kind.startsWith("dependency-")).length;
        if (conditions.length || pending) {
          add(
            "due-soon",
            `${subject} is due ${due.value}, within ${AT_RISK_DAYS} days, with ${conditions.length} unresolved condition(s) and ${pending} dependency issue(s)`,
            [due.id, ...conditions.map((c) => c.id)],
          );
          atRisk = true;
        }
      }
    }
    const result = overdue
      ? "overdue"
      : blocked
        ? "blocked"
        : atRisk
          ? "at-risk"
          : owner && due
            ? "on-track"
            : "unknown";
    return { ...base, health: result, path: reasons.find((r) => r.path)?.path ?? null };
  }

  function recommendations(h) {
    const out = [];
    const add = (action, target, capability, condition, evidence) =>
      out.push({
        commitment: h.commitment,
        condition,
        action,
        target,
        capability,
        authority:
          capability === "knowledge.confirm"
            ? "a person with knowledge.confirm"
            : "a person or application with knowledge.contribute",
        evidence,
        executed: false,
      });
    for (const r of h.reasons) {
      if (r.kind === "unowned")
        add("assign-owner", h.commitment, "knowledge.confirm", r.message, r.claims);
      if (r.kind === "awaiting-confirmation")
        add("accept-or-cancel", h.commitment, "knowledge.confirm", r.message, r.claims);
      if (r.kind === "overdue")
        add(
          "request-fulfillment-evidence-or-new-date",
          h.owner ?? h.commitment,
          "knowledge.contribute",
          r.message,
          r.claims,
        );
      if (
        r.kind === "blocked" ||
        r.kind === "dependency-blocked" ||
        r.kind === "dependency-at-risk"
      )
        add(
          "review-dependency",
          r.path?.at(-1) ?? h.commitment,
          "knowledge.contribute",
          r.message,
          r.claims,
        );
      if (r.kind === "no-confirmed-date" || r.kind === "no-due-date")
        add("confirm-due-date", h.owner ?? h.commitment, "knowledge.confirm", r.message, r.claims);
      if (r.kind === "due-soon")
        add(
          "confirm-delivery-date",
          h.owner ?? h.commitment,
          "knowledge.contribute",
          r.message,
          r.claims,
        );
      if (r.kind === "fulfillment-disputed")
        add("review-fulfillment-evidence", h.commitment, "knowledge.confirm", r.message, r.claims);
    }
    return out;
  }

  async function recordHealth(subject, by, why) {
    const h = await health(subject);
    const proposals = recommendations(h);
    const assessed = await k.assessHealth(h, proposals, who(by), why);
    return {
      ...h,
      recommendations: proposals,
      assessment: assessed.id,
      superseded: assessed.superseded,
    };
  }

  async function subjects() {
    const { records } = await host("db.query", {
      collection: "knowledge_claims",
      request: { where: [{ field: "attribute", eq: "lifecycle" }], limit: SCAN },
    });
    const found = [
      ...new Set(
        records.filter((c) => KEY.test(c.subject) && c.status === "active").map((c) => c.subject),
      ),
    ].sort();
    return { subjects: found, truncated: records.length >= SCAN };
  }

  async function describe(subject, at = now()) {
    const h = await health(subject, at);
    const valid = (await claimsAbout(subject)).filter((c) => holds(c, at)).sort(newest);
    const value = (attribute) => valid.find((c) => c.attribute === attribute)?.value ?? null;
    const lifecycle = (await claimsAbout(subject, "lifecycle")).sort(newest);
    return {
      ...h,
      recommendations: recommendations(h),
      outcome: value("outcome"),
      beneficiary: value("customer") ?? value("beneficiary"),
      project: value("project"),
      changedAt: lifecycle[0]?.recordedAt ?? null,
    };
  }

  async function list(args, underReview) {
    const limit = Math.min(Number(args.limit ?? 20), MAX_LIST);
    need(Number.isInteger(limit) && limit > 0, `limit is 1-${MAX_LIST}`);
    const at = now();
    const all = await subjects();
    const review = args.awaitingReview === true ? await underReview(all.subjects) : null;
    const out = [];
    for (const subject of all.subjects.slice(0, MAX_LIST)) {
      const c = await describe(subject, at);
      const matches =
        (args.owner === undefined || c.owner === args.owner) &&
        (args.project === undefined || c.project === args.project) &&
        (args.beneficiary === undefined || c.beneficiary === args.beneficiary) &&
        (args.lifecycle === undefined || c.lifecycle === args.lifecycle) &&
        (args.health === undefined || c.health === args.health) &&
        (args.unowned !== true || (c.lifecycle === "accepted" && !c.owner)) &&
        (args.awaitingConfirmation !== true || c.lifecycle === "proposed") &&
        (review === null || review.has(subject)) &&
        (args.recentlyFulfilled !== true ||
          (c.lifecycle === "fulfilled" &&
            Date.parse(at) - Date.parse(c.changedAt) < RECENT_DAYS * DAY));
      if (matches) out.push(c);
    }
    return {
      at,
      commitments: out.slice(0, limit),
      truncated: out.length > limit || all.subjects.length > MAX_LIST || all.truncated,
    };
  }

  async function related(asked) {
    const at = now();
    const found = new Set(asked.filter((s) => KEY.test(s)));
    for (const subject of asked) {
      const { records } = await host("db.query", {
        collection: "knowledge_claims",
        request: { where: [{ field: "valueRef", eq: subject }], limit: SCAN },
      });
      for (const c of records)
        if (
          KEY.test(c.subject) &&
          holds(c, at) &&
          ["project", "customer", "beneficiary", "owner", "participant", "depends-on"].includes(
            c.attribute,
          )
        )
          found.add(c.subject);
    }
    const out = [];
    for (const subject of [...found].sort().slice(0, MAX_CONTEXT)) {
      const h = await health(subject, at);
      if (h.lifecycle) out.push(h);
    }
    return { at, commitments: out, truncated: found.size > MAX_CONTEXT, text: contextText(out) };
  }

  function contextText(entries) {
    const label = (h) =>
      h.lifecycle === "proposed"
        ? "proposed, awaiting confirmation; not a commitment yet"
        : h.lifecycle === "accepted"
          ? `accepted, health ${h.health}`
          : h.lifecycle === "fulfilled"
            ? `fulfilled${h.disputed ? ", fulfillment disputed" : ""}`
            : h.lifecycle;
    const lines = [];
    let size = 0;
    for (const h of entries) {
      const why = h.reasons
        .slice(0, 3)
        .map((r) => `${r.message}${r.claims.length ? ` (claims ${r.claims.join(", ")})` : ""}`)
        .join("; ");
      const line = `[${h.commitment}: ${label(h)}; owner ${h.owner ?? "none confirmed"}${h.due ? `; due ${h.due}` : ""}; claim ${h.lifecycleClaim}] ${why}`;
      if (size + line.length + 1 > MAX_CONTEXT_CHARS) break;
      lines.push(line);
      size += line.length + 1;
    }
    return lines.join("\n");
  }

  return { ops, health, list, related, describe, recommendations, existing };
}
