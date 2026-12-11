import { createHash } from "node:crypto";
import { PROGRAM_SECTION } from "./wasm.mjs";

export const ARTIFACT_FORMAT = "appboundry.app/1";
export const GUEST_ABI = "appboundry-guest/1";
export const GUEST_SNAPSHOT_CONTRACT = "appboundry.guest-snapshot/v1";
export const DELIVER_PERMISSION = "eve.deliver";
export const INSPECT_PERMISSION = "eve.inspect";
export const DEFINITIONS = "eve_definitions";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const delivery = (extra, required) => ({
  type: "object",
  additionalProperties: false,
  required: ["session", "conversation", ...required],
  properties: {
    session: {
      type: "string",
      description:
        "<application>.<conversation>: the session this delivery belongs to (agents@1 serializes per session; connections@1 keeps it to the calling application's own)",
    },
    conversation: {
      type: "string",
      description: "The conversation within the calling application",
    },
    assertion: {
      type: "string",
      description:
        "The calling application's signed assertion of the person asking (ES256 JWT); the host verifies and removes it",
    },
    ...extra,
  },
});

const DURABLE = { resume: "eve:resume", cancel: "eve:cancel" };

export const functionsFor = (durableWork) => [
  {
    name: "eve:deliver",
    kind: "action",
    access: DELIVER_PERMISSION,
    description:
      "Delivers a message to the agent in one application's conversation and returns the turn's result.",
    args: delivery(
      {
        message: { type: "string" },
        subjects: {
          type: "array",
          items: { type: "string" },
          maxItems: 10,
          description:
            "Subjects this conversation is about (<type>:<key>); eve is told of their open organizational changes and related commitments when the person may read knowledge",
        },
      },
      ["message"],
    ),
    timeoutMs: 600_000,
    agent: { session: "session", actor: "assertion", ...(durableWork && DURABLE) },
  },
  {
    name: "eve:answer",
    kind: "action",
    access: DELIVER_PERMISSION,
    description:
      "Answers the agent's pending approvals or questions in one application's conversation.",
    args: delivery({ answers: { type: "array", items: { type: "object" } } }, ["answers"]),
    timeoutMs: 600_000,
    agent: { session: "session", actor: "assertion", ...(durableWork && DURABLE) },
  },
  ...(durableWork
    ? [
        {
          name: "eve:cancel",
          kind: "action",
          access: DELIVER_PERMISSION,
          description:
            "Cancels the agent's work in one application's conversation: the host stops what is running and the turn and the agents it started end cancelled.",
          args: {
            ...delivery({}, []),
            required: ["session"],
          },
          timeoutMs: 600_000,
          agent: { session: "session", actor: "assertion", ...DURABLE },
        },
        {
          name: "eve:resume",
          kind: "action",
          access: DELIVER_PERMISSION,
          description:
            "Continues the unfinished work of one conversation's session; the host calls it (agents@2).",
          args: {
            type: "object",
            additionalProperties: false,
            required: ["session"],
            properties: { session: { type: "string" } },
          },
          timeoutMs: 600_000,
          agent: { session: "session", ...DURABLE },
        },
      ]
    : []),
];

export const DEFINITION_FUNCTIONS = [
  {
    name: "eve:definition",
    kind: "query",
    access: INSPECT_PERMISSION,
    description:
      "Returns the agent definition this installation serves, or one it served before, with the history of definitions it has served.",
    args: {
      type: "object",
      additionalProperties: false,
      properties: {
        revision: { type: "string", description: "A definition revision (sha256:<hex>)" },
      },
    },
  },
  {
    name: "eve:record_definition",
    kind: "mutation",
    access: "internal",
    description:
      "Records the definition this installation serves when it differs from the last one recorded; eve calls it before it acts.",
    args: { type: "object" },
  },
];

const DEFINITION_COLLECTION = {
  name: DEFINITIONS,
  schema: {
    type: "object",
    required: ["schema", "seq", "revision", "servedFrom", "definition", "implementation"],
    properties: {
      schema: { type: "integer" },
      seq: { type: "integer" },
      revision: { type: "string" },
      previous: { type: ["string", "null"] },
      servedFrom: { type: "string" },
      definition: { type: "object" },
      implementation: { type: "object" },
    },
  },
};

export const KNOWLEDGE = {
  claims: "knowledge_claims",
  events: "knowledge_events",
  assessments: "knowledge_assessments",
  contribute: "knowledge.contribute",
  confirm: "knowledge.confirm",
  read: "knowledge.read",
};

const object = (properties, required = []) => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});
const person = {
  assertion: {
    type: "string",
    description:
      "The calling application's signed assertion of the person (ES256 JWT); the host verifies and removes it",
  },
};
const claimValue = {
  subject: { type: "string", description: "<type>:<key>, for example project:atlas" },
  attribute: { type: "string", description: "What is said of the subject, for example owner" },
  value: { description: "The value: JSON, or another subject (<type>:<key>)" },
  cardinality: { type: "string", enum: ["one", "many"] },
  validFrom: { type: "string", description: "When it became true (ISO 8601)" },
  validTo: { type: "string", description: "When it stopped being true (ISO 8601)" },
  source: {
    type: "object",
    description: "Where it comes from: { kind?, ref?, note? }",
  },
  links: { type: "array", items: { type: "string" } },
  reason: { type: "string" },
  key: {
    type: "string",
    description: "An idempotency key: a repeated call with the same key returns the first result",
  },
};
const knowledgeAction = (name, description, args, requires) => ({
  name,
  kind: "action",
  access: DELIVER_PERMISSION,
  description,
  args: object({ ...person, ...args.properties }, args.required),
  connection: { actor: "assertion", requires },
});

const commitment = {
  type: "string",
  description: "commitment:<key>, for example commitment:northstar-delivery",
};
const subjectRef = (description) => ({ type: "string", description });
const date = { type: "string", description: "A date (YYYY-MM-DD) or an ISO time in UTC" };
const source = claimValue.source;
const reason = { type: "string" };
const key = claimValue.key;

const commitmentFunctions = () => [
  knowledgeAction(
    "commitment:propose",
    "Proposes a commitment: what is promised, to whom, by whom and when. A proposal is not a commitment until a person with authority accepts it.",
    {
      properties: {
        commitment,
        outcome: { type: "string", description: "What is promised" },
        beneficiary: subjectRef("Whom it is promised to, for example customer:northstar"),
        project: subjectRef("The project it belongs to, for example project:atlas"),
        owner: subjectRef("The person proposed to own it, person:<key>"),
        due: date,
        target: { ...date, description: "A target date: an aim, not a confirmed due date" },
        dependsOn: { type: "array", items: { type: "string" }, maxItems: 20 },
        conditions: { type: "array", items: { type: "string" }, maxItems: 20 },
        participants: { type: "array", items: { type: "string" }, maxItems: 20 },
        basis: {
          type: "string",
          enum: ["asserted", "inferred"],
          description: "inferred for a commitment extracted from a conversation or a document",
        },
        conversation: { type: "string" },
        source,
        reason,
        key,
      },
      required: ["commitment", "outcome", "beneficiary"],
    },
    [KNOWLEDGE.contribute],
  ),
  knowledgeAction(
    "commitment:accept",
    "Accepts a proposed commitment and confirms its terms, as a person with authority to confirm organizational knowledge.",
    {
      properties: { commitment, acceptInference: { type: "boolean" }, source, reason, key },
      required: ["commitment"],
    },
    [KNOWLEDGE.confirm],
  ),
  knowledgeAction(
    "commitment:assign",
    "Assigns or reassigns a commitment's owner, as a person with authority. The previous owner is kept in its history.",
    {
      properties: { commitment, owner: subjectRef("person:<key>"), source, reason, key },
      required: ["commitment", "owner", "reason"],
    },
    [KNOWLEDGE.confirm],
  ),
  knowledgeAction(
    "commitment:release",
    "Reports that a commitment's owner is no longer responsible for it. The ownership ends and is kept; the commitment needs a new owner.",
    {
      properties: {
        commitment,
        owner: subjectRef("The owner being released, person:<key>"),
        source,
        reason,
        key,
      },
      required: ["commitment", "reason"],
    },
    [KNOWLEDGE.contribute],
  ),
  knowledgeAction(
    "commitment:acknowledge",
    "Records that the assigned owner, signed in as themselves, acknowledges the commitment.",
    { properties: { commitment, reason, key }, required: ["commitment"] },
    [KNOWLEDGE.contribute],
  ),
  knowledgeAction(
    "commitment:amend",
    "Amends a term of a commitment (outcome, project, customer, beneficiary, due or target), as a person with authority. The previous term is kept.",
    {
      properties: {
        commitment,
        attribute: {
          type: "string",
          enum: ["outcome", "project", "customer", "beneficiary", "due", "target"],
        },
        value: { type: "string" },
        source,
        reason,
        key,
      },
      required: ["commitment", "attribute", "value", "reason"],
    },
    [KNOWLEDGE.confirm],
  ),
  knowledgeAction(
    "commitment:depend",
    "Records that a commitment depends on another commitment.",
    {
      properties: { commitment, on: commitment, source, reason, key },
      required: ["commitment", "on"],
    },
    [KNOWLEDGE.contribute],
  ),
  knowledgeAction(
    "commitment:block",
    "Records what blocks a commitment, as observed.",
    { properties: { commitment, source, reason, key }, required: ["commitment", "reason"] },
    [KNOWLEDGE.contribute],
  ),
  knowledgeAction(
    "commitment:evidence",
    "Records observed evidence about a commitment, such as a deployment or a customer's sign-off. Evidence fulfils nothing by itself.",
    {
      properties: {
        commitment,
        evidence: { type: "object", description: "{ kind?, ref?, note? }" },
        reason,
        key,
      },
      required: ["commitment", "evidence"],
    },
    [KNOWLEDGE.contribute],
  ),
  knowledgeAction(
    "commitment:fulfill",
    "Records that a commitment is fulfilled, on a named piece of its observed evidence, as a person with authority.",
    {
      properties: {
        commitment,
        evidence: { type: "string", description: "The evidence claim id" },
        reason,
        key,
      },
      required: ["commitment", "evidence", "reason"],
    },
    [KNOWLEDGE.confirm],
  ),
  knowledgeAction(
    "commitment:close",
    "Records that a commitment was breached, cancelled, or superseded by another commitment, as a person with authority.",
    {
      properties: {
        commitment,
        outcome: { type: "string", enum: ["breached", "cancelled", "superseded"] },
        by: commitment,
        source,
        reason,
        key,
      },
      required: ["commitment", "outcome", "reason"],
    },
    [KNOWLEDGE.confirm],
  ),
  knowledgeAction(
    "commitment:review",
    "Records a commitment's current health, with its reasons and recommended actions, as an assessment.",
    { properties: { commitment, key }, required: ["commitment"] },
    [KNOWLEDGE.contribute],
  ),
  knowledgeAction(
    "commitment:list",
    "Lists commitments with their lifecycle and health, filtered by owner, project, beneficiary, lifecycle, health or what needs attention.",
    {
      properties: {
        owner: { type: "string" },
        project: { type: "string" },
        beneficiary: { type: "string" },
        lifecycle: {
          type: "string",
          enum: ["proposed", "accepted", "fulfilled", "breached", "cancelled", "superseded"],
        },
        health: {
          type: "string",
          enum: ["on-track", "at-risk", "blocked", "overdue", "fulfilled", "unknown"],
        },
        unowned: { type: "boolean" },
        awaitingConfirmation: { type: "boolean" },
        awaitingReview: { type: "boolean" },
        recentlyFulfilled: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
    },
    [KNOWLEDGE.read],
  ),
  knowledgeAction(
    "commitment:get",
    "Returns one commitment: its terms, lifecycle, health and reasons, every claim and event in its history, and its assessments.",
    { properties: { commitment }, required: ["commitment"] },
    [KNOWLEDGE.read],
  ),
];

export const KNOWLEDGE_FUNCTIONS = [
  knowledgeAction(
    "knowledge:record",
    "Records a claim about the organization, with where it comes from: observed by the application or asserted by its person. It is not established until a person with authority confirms it.",
    {
      properties: { ...claimValue, basis: { type: "string", enum: ["observed", "asserted"] } },
      required: ["subject", "attribute", "value"],
    },
    [KNOWLEDGE.contribute],
  ),
  knowledgeAction(
    "knowledge:confirm",
    "Confirms a current claim, as a person with authority to confirm organizational knowledge.",
    {
      properties: {
        claim: { type: "string" },
        reason: { type: "string" },
        acceptInference: { type: "boolean" },
        key: claimValue.key,
      },
      required: ["claim"],
    },
    [KNOWLEDGE.confirm],
  ),
  knowledgeAction(
    "knowledge:dispute",
    "Disputes an active claim, giving the reason. The claim stays visible, as disputed.",
    {
      properties: { claim: { type: "string" }, reason: { type: "string" }, key: claimValue.key },
      required: ["claim", "reason"],
    },
    [KNOWLEDGE.contribute],
  ),
  knowledgeAction(
    "knowledge:retract",
    "Retracts a claim its own contributor no longer stands by. Its history is kept.",
    {
      properties: { claim: { type: "string" }, reason: { type: "string" }, key: claimValue.key },
      required: ["claim"],
    },
    [KNOWLEDGE.contribute],
  ),
  knowledgeAction(
    "knowledge:supersede",
    "Replaces a current claim with a new value, as a person with authority to confirm. The old claim is kept, superseded.",
    {
      properties: { claim: { type: "string" }, ...claimValue },
      required: ["claim", "value"],
    },
    [KNOWLEDGE.confirm],
  ),
  knowledgeAction(
    "knowledge:resolve",
    "Resolves a disagreement: keeps one current claim, confirmed, and supersedes the claims that disagree with it.",
    {
      properties: { keep: { type: "string" }, reason: { type: "string" }, key: claimValue.key },
      required: ["keep", "reason"],
    },
    [KNOWLEDGE.confirm],
  ),
  knowledgeAction(
    "knowledge:claims",
    "Lists claims by subject, attribute, referenced subject, application, person, basis or status; current ones only, or as of a time.",
    {
      properties: {
        subject: { type: "string" },
        attribute: { type: "string" },
        valueRef: { type: "string" },
        application: { type: "string" },
        actor: { type: "string" },
        basis: { type: "string" },
        status: { type: "string" },
        current: { type: "boolean" },
        at: { type: "string" },
        limit: { type: "integer" },
      },
      required: [],
    },
    [KNOWLEDGE.read],
  ),
  knowledgeAction(
    "knowledge:history",
    "Shows a claim, every change to it, and the current claims that disagree with it.",
    { properties: { claim: { type: "string" } }, required: ["claim"] },
    [KNOWLEDGE.read],
  ),
  knowledgeAction(
    "knowledge:revalidate",
    "Records that an application's knowledge needs revalidation, for example after it was revoked: an assessment lists its current claims. Nothing is invalidated.",
    {
      properties: {
        application: { type: "string" },
        reason: { type: "string" },
        key: claimValue.key,
      },
      required: ["application", "reason"],
    },
    [KNOWLEDGE.confirm],
  ),
  knowledgeAction(
    "knowledge:acknowledge",
    "Acknowledges an impact assessment, or asks for more evidence. It approves nothing.",
    {
      properties: {
        assessment: { type: "string" },
        outcome: { type: "string", enum: ["acknowledge", "request-evidence"] },
        reason: { type: "string" },
        key: claimValue.key,
      },
      required: ["assessment"],
    },
    [KNOWLEDGE.contribute],
  ),
  knowledgeAction(
    "knowledge:decide",
    "Decides an impact assessment as a person with authority: confirms the change, rejects its interpretation, or resolves a conflict by keeping one claim.",
    {
      properties: {
        assessment: { type: "string" },
        outcome: { type: "string", enum: ["confirm", "reject", "resolve"] },
        keep: { type: "string" },
        reason: { type: "string" },
        acceptInference: { type: "boolean" },
        key: claimValue.key,
      },
      required: ["assessment", "outcome", "reason"],
    },
    [KNOWLEDGE.confirm],
  ),
  knowledgeAction(
    "knowledge:assessments",
    "Lists impact assessments, newest first, by subject and status.",
    {
      properties: {
        subject: { type: "string" },
        status: { type: "string" },
        limit: { type: "integer" },
      },
      required: [],
    },
    [KNOWLEDGE.read],
  ),
  knowledgeAction(
    "knowledge:assessment",
    "Shows one impact assessment: what changed, what was believed, the evidence, what is affected and why, what is unknown, the proposals, and every review.",
    { properties: { assessment: { type: "string" } }, required: ["assessment"] },
    [KNOWLEDGE.read],
  ),
  knowledgeAction(
    "knowledge:changes",
    "The open organizational changes affecting some subjects, bounded, as eve is told of them in a conversation.",
    {
      properties: { subjects: { type: "array", items: { type: "string" } } },
      required: ["subjects"],
    },
    [KNOWLEDGE.read],
  ),
  knowledgeAction(
    "knowledge:context",
    "Projects what is currently known about some subjects, bounded, each fact labelled established, unconfirmed, inferred or disputed, with its claim id; disagreements are listed.",
    {
      properties: { subjects: { type: "array", items: { type: "string" } } },
      required: ["subjects"],
    },
    [KNOWLEDGE.read],
  ),
  ...commitmentFunctions(),
  {
    name: "knowledge:apply",
    kind: "mutation",
    access: "internal",
    description:
      "Applies one knowledge operation atomically; only eve's knowledge actions call it.",
    args: { type: "object" },
  },
  {
    name: "knowledge:read",
    kind: "query",
    access: "internal",
    description: "Reads organizational knowledge; only eve's knowledge actions call it.",
    args: { type: "object" },
  },
];

const KNOWLEDGE_COLLECTIONS = [
  {
    name: KNOWLEDGE.claims,
    schema: {
      type: "object",
      required: ["schema", "subject", "attribute", "basis", "status", "provenance", "recordedAt"],
      properties: {
        schema: { type: "integer" },
        subject: { type: "string" },
        attribute: { type: "string" },
        value: {},
        valueRef: { type: ["string", "null"] },
        cardinality: { type: "string" },
        basis: { type: "string" },
        status: { type: "string" },
        confirmation: { type: ["object", "null"] },
        provenance: { type: "object" },
        confidence: { type: ["number", "null"] },
        scope: { type: "string" },
        validFrom: { type: ["string", "null"] },
        validTo: { type: ["string", "null"] },
        recordedAt: { type: "string" },
        changedAt: { type: "string" },
        supersedes: { type: ["string", "null"] },
        supersededBy: { type: ["string", "null"] },
        supersededAt: { type: ["string", "null"] },
        links: { type: "array" },
      },
    },
  },
  {
    name: KNOWLEDGE.events,
    schema: {
      type: "object",
      required: ["schema", "claim", "type", "at", "by"],
      properties: {
        schema: { type: "integer" },
        claim: { type: "string" },
        type: { type: "string" },
        at: { type: "string" },
        by: { type: "object" },
        reason: { type: ["string", "null"] },
        related: { type: ["string", "null"] },
        change: { type: ["object", "null"] },
        assessment: { type: ["string", "null"] },
      },
    },
  },
  {
    name: KNOWLEDGE.assessments,
    schema: {
      type: "object",
      required: ["schema", "key", "trigger", "basis", "status", "createdAt"],
      properties: {
        schema: { type: "integer" },
        key: { type: "string" },
        trigger: { type: "object" },
        basis: { type: "string" },
        rules: { type: "array" },
        affected: { type: "array" },
        findings: { type: "array" },
        missing: { type: "array" },
        conflicts: { type: "array" },
        evidence: { type: "array" },
        proposals: { type: "array" },
        truncated: { type: "boolean" },
        status: { type: "string" },
        reviews: { type: "array" },
        decision: { type: ["object", "null"] },
        createdAt: { type: "string" },
        changedAt: { type: "string" },
        supersededBy: { type: ["string", "null"] },
      },
    },
  },
];

export const FUNCTIONS = functionsFor(false);

export const interfacesFor = (requires, durableWork = false) => ({
  actions: 1,
  agents: durableWork ? 3 : 1,
  concurrency: 1,
  connections: 1,
  identity: 1,
  model: 1,
  sessions: 1,
  ...(requires.length ? { capabilities: 1 } : {}),
});

export function artifactManifest({
  application,
  producer,
  module,
  program,
  requires,
  omitted,
  durableWork = false,
}) {
  return {
    format: ARTIFACT_FORMAT,
    runtime: { abi: GUEST_ABI, interfaces: interfacesFor(requires, durableWork) },
    producer,
    application,
    module: {
      path: "module.wasm",
      sha256: sha256(module),
      size: module.byteLength,
      imports: [],
      program: { section: PROGRAM_SECTION, sha256: sha256(program), size: program.byteLength },
    },
    functions: [...functionsFor(durableWork), ...DEFINITION_FUNCTIONS, ...KNOWLEDGE_FUNCTIONS],
    collections: [DEFINITION_COLLECTION, ...KNOWLEDGE_COLLECTIONS],
    ...(requires.length ? { requires } : {}),
    identity: {
      roles: { member: [DELIVER_PERMISSION], auditor: [INSPECT_PERMISSION] },
      devUsers: [],
      sessionTtlMs: 3_600_000,
    },
    services: {},
    permissions: {
      collections: {
        read: [DEFINITIONS, KNOWLEDGE.claims, KNOWLEDGE.events, KNOWLEDGE.assessments],
        write: [DEFINITIONS, KNOWLEDGE.claims, KNOWLEDGE.events, KNOWLEDGE.assessments],
      },
      services: [],
      network: "none",
      filesystem: "none",
    },
    appport: {
      protocol: "appport/1",
      application: { id: application.id, name: application.name, version: application.version },
      capabilities: [],
    },
    frontend: null,
    omitted,
    execution: { snapshotCompatibility: { contract: GUEST_SNAPSHOT_CONTRACT, declared: true } },
  };
}
