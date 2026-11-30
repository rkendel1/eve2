import { createHash } from "node:crypto";
import { PROGRAM_SECTION } from "./wasm.mjs";

export const ARTIFACT_FORMAT = "appboundry.app/1";
export const GUEST_ABI = "appboundry-guest/1";
export const DELIVER_PERMISSION = "eve.deliver";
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
            "Subjects this conversation is about (<type>:<key>); eve is told of their open organizational changes when the person may read knowledge",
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
    functions: [...functionsFor(durableWork), ...KNOWLEDGE_FUNCTIONS],
    collections: KNOWLEDGE_COLLECTIONS,
    ...(requires.length ? { requires } : {}),
    identity: { roles: { member: [DELIVER_PERMISSION] }, devUsers: [], sessionTtlMs: 3_600_000 },
    services: {},
    permissions: {
      collections: {
        read: [KNOWLEDGE.claims, KNOWLEDGE.events, KNOWLEDGE.assessments],
        write: [KNOWLEDGE.claims, KNOWLEDGE.events, KNOWLEDGE.assessments],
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
  };
}
