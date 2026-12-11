import "./prelude.js";
import { host, protocol, serve, sleep } from "./abg.js";
import { HostLanguageModel } from "./model.js";
import { GenerateLanguageModel } from "./generate-model.js";
import { createEveHost } from "eve/experimental/host";
import { ContextContainer, contextStorage } from "#context/container.js";
import { loadAgent } from "./agent.js";
import { knowledgeFunctions, withChanges } from "./knowledge.js";
import { definitionFunctions, definitionRevision, recordDefinition } from "./definition.js";

const references = [];
const storeOn = (prefix) => ({
  appendLine: async (sessionId, index, line) =>
    void (await host(`${prefix}.appendLine`, { sessionId, index, line })),
  readLines: async (sessionId) => (await host(`${prefix}.readLines`, { sessionId })).lines,
  saveSession: async (sessionId, record) =>
    void (await host(`${prefix}.saveSession`, { sessionId, record })),
  readSessions: async () => (await host(`${prefix}.readSessions`, {})).sessions,
});
let started;
const eveFor = (durable, contract, scope, cancel = false) =>
  (started ??= loadAgent().then((agent) =>
    createEveHost({
      agent,
      ...(durable && { store: storeOn(protocol() === "appboundry" ? "sessions" : "store") }),
      ...(scope !== undefined && {
        restore: { connection: scope, ...(cancel && { cancel: true }) },
      }),
      models: {
        resolve: (reference) => {
          references.push(reference.id);
          return contract === "generate"
            ? new GenerateLanguageModel(reference.id, (request) => host("model.generate", request))
            : new HostLanguageModel(reference.id);
        },
      },
    }),
  ));

const summary = (result) => ({
  status: result.status,
  sessionId: result.sessionId,
  reply: result.reply ?? null,
  interactions: JSON.parse(JSON.stringify(result.interactions ?? [])),
  error: result.error ? String(result.error.message ?? result.error) : null,
  definition: definitionRevision(),
});

const recordServed = () => (protocol() === "appboundry" ? recordDefinition() : undefined);

const within = (promise, ms, what) =>
  Promise.race([
    promise,
    sleep(ms).then(() => Promise.reject(new Error(`${what} did not settle within ${ms} ms`))),
  ]);

async function sessionLines(eve, sessionId, limit = 60) {
  const lines = [];
  try {
    const reader = (await eve.runtime.getLineStream(sessionId)).getReader();
    while (lines.length < limit) {
      const next = await within(reader.read(), 200, "the session stream");
      if (next.done) break;
      lines.push(JSON.stringify(next.value).slice(0, 600));
    }
    reader.releaseLock();
  } catch (error) {
    lines.push(`(stream: ${String(error?.message ?? error)})`);
  }
  return lines;
}

async function deliver(request, act) {
  const connection = { application: request.application, conversation: request.conversation };
  const starting = started === undefined;
  const t0 = Date.now();
  const eve = await eveFor(
    request.durable === true,
    request.models,
    request.scoped ? connection : undefined,
  );
  const t1 = Date.now();
  let start;
  if (request.scoped) {
    const { refused, restored } = await eve.restoration;
    if (starting)
      start = { loadMs: t1 - t0, restoreMs: Date.now() - t1, restored: restored.length };
    if (refused.length > 0) {
      throw Object.assign(
        new Error(
          `${request.application} conversation "${request.conversation}" has a stored session this eve cannot restore (${refused.map((r) => `${r.sessionId}: ${r.reason}`).join("; ")}); its record is left as it was, and nothing is delivered.`,
        ),
        { code: "SESSION_UNRESTORABLE" },
      );
    }
  }
  await recordServed();
  const conversation = eve.connect(connection);
  const accepted = await act(conversation);
  try {
    const result = await within(
      accepted.result(),
      request.resultMs ?? 120_000,
      "the delivery's result",
    );
    await within(eve.idle(), request.idleMs ?? 120_000, "eve's idle");
    await settle();
    return { ...summary(result), modelReferences: references.splice(0), ...(start && { start }) };
  } catch (error) {
    const lines = await sessionLines(eve, accepted.sessionId);
    throw Object.assign(
      new Error(
        `${String(error?.message ?? error)}\nsession ${accepted.sessionId} lines:\n${lines.join("\n")}`,
      ),
      { stack: error?.stack },
    );
  }
}

const settle = async () => {
  if (__EVE_APPLICATION__.durableWork && protocol() === "appboundry")
    await host("agents.settle", {});
};

async function lastOutcome(eve, connection) {
  const session = await eve.connect(connection).resolveSession();
  if (session === undefined) return { sessionId: null, outcome: null };
  const reader = (await eve.runtime.getEventStream(session.id, { follow: false })).getReader();
  let outcome = null;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    if (next.value.type === "turn.settled") outcome = next.value.data.outcome;
  }
  return { sessionId: session.id, outcome };
}

async function cancel(request) {
  const connection = { application: request.application, conversation: request.conversation };
  const eve = await eveFor(true, request.models, connection, true);
  const { refused } = await eve.restoration;
  if (refused.length > 0) {
    throw Object.assign(
      new Error(
        `${request.application} conversation "${request.conversation}" has a stored session this eve cannot restore (${refused.map((r) => `${r.sessionId}: ${r.reason}`).join("; ")}); its record is left as it was, and its work is not cancelled.`,
      ),
      { code: "SESSION_UNRESTORABLE" },
    );
  }
  await within(eve.idle(), request.idleMs ?? 540_000, "eve's idle");
  await settle();
  return { ...(await lastOutcome(eve, connection)), modelReferences: references.splice(0) };
}

async function resume(request) {
  const connection = { application: request.application, conversation: request.conversation };
  const eve = await eveFor(true, request.models, connection);
  const { refused, restored } = await eve.restoration;
  if (refused.length > 0) {
    throw Object.assign(
      new Error(
        `${request.application} conversation "${request.conversation}" has a stored session this eve cannot restore (${refused.map((r) => `${r.sessionId}: ${r.reason}`).join("; ")}); its record is left as it was, and its work is not continued.`,
      ),
      { code: "SESSION_UNRESTORABLE" },
    );
  }
  await recordServed();
  await within(eve.idle(), request.idleMs ?? 540_000, "eve's idle");
  await settle();
  return {
    resumed: true,
    restored: restored.length,
    definition: definitionRevision(),
    modelReferences: references.splice(0),
  };
}

const send = (request) =>
  deliver(request, (conversation) =>
    conversation.send(request.message, { auth: request.auth ?? null }),
  );
const answer = (request) =>
  deliver(request, (conversation) =>
    conversation.deliver({ answers: request.answers }, { auth: request.auth ?? null }),
  );

async function contextTests() {
  const a = new ContextContainer();
  const b = new ContextContainer();
  const tests = {};
  tests.asyncContextIsTheHosts = typeof globalThis.AsyncContext?.Variable === "function";
  tests.survivesAwait = await contextStorage.run(a, async () => {
    await Promise.resolve();
    await null;
    return contextStorage.getStore() === a;
  });
  tests.survivesHostRoundTrip = await contextStorage.run(a, async () => {
    await host("test.echo", { tag: "single" });
    return contextStorage.getStore() === a;
  });
  const work = (store, tag) =>
    contextStorage.run(store, async () => {
      const seen = [];
      for (let i = 0; i < 3; i++) {
        await host("test.echo", { tag, i });
        seen.push(
          contextStorage.getStore() === store
            ? tag
            : contextStorage.getStore() === undefined
              ? "none"
              : "other",
        );
      }
      return seen;
    });
  const [seenA, seenB] = await Promise.all([work(a, "a"), work(b, "b")]);
  tests.concurrentIsolation = {
    a: seenA,
    b: seenB,
    ok: seenA.every((x) => x === "a") && seenB.every((x) => x === "b"),
  };
  const c = new ContextContainer();
  const d = new ContextContainer();
  const [seenC, seenD] = await Promise.all([work(c, "c"), work(d, "d")]);
  tests.concurrentIsolationFirstFinishesFirst = {
    c: seenC,
    d: seenD,
    ok: seenC.every((x) => x === "c") && seenD.every((x) => x === "d"),
  };
  tests.nestedRunRestores = await contextStorage.run(a, async () => {
    const inner = await contextStorage.run(b, async () => {
      await host("test.echo", { tag: "inner" });
      return contextStorage.getStore() === b;
    });
    await host("test.echo", { tag: "outer" });
    return inner && contextStorage.getStore() === a;
  });
  tests.noLeakOutsideRun = await (async () => {
    await contextStorage.run(a, async () => host("test.echo", { tag: "leak" }));
    await host("test.echo", { tag: "after" });
    return contextStorage.getStore() === undefined;
  })();
  return { tests, ok: Object.values(tests).every((t) => t === true || t?.ok === true) };
}

function probe() {
  const g = globalThis;
  return {
    asyncHooks: typeof g.AsyncLocalStorage,
    fetchIsHostOperation: typeof g.fetch === "function",
    XMLHttpRequest: typeof g.XMLHttpRequest,
    WebSocket: typeof g.WebSocket,
    require: typeof g.require,
    processEnvKeys: Object.keys(g.process?.env ?? {}),
    suspiciousGlobals: Object.getOwnPropertyNames(g).filter((n) =>
      /key|secret|token|credential/i.test(n),
    ),
  };
}

async function fetchElsewhere(request) {
  try {
    const response = await fetch(request.url, { method: request.method ?? "GET" });
    return { refused: false, status: response.status };
  } catch (error) {
    return { refused: true, code: error.code ?? null, message: error.message };
  }
}

async function restore(request) {
  const eve = await eveFor(true);
  const restoration = await eve.restoration;
  await within(eve.idle(), request.idleMs ?? 120_000, "eve's idle after restoring");
  return { restoration, modelReferences: references.splice(0) };
}

const authOf = (invocation, application) => {
  const actor = invocation.actor;
  if (actor) {
    return {
      attributes: { application, ...(actor.roles ? { roles: [...actor.roles] } : {}) },
      authenticator: `appboundry-connection:${application}`,
      issuer: actor.issuer,
      principalId: actor.id,
      principalType: actor.type,
      subject: actor.id,
    };
  }
  const principal = invocation.principal;
  return principal
    ? {
        attributes: { application, roles: [...(principal.roles ?? [])] },
        authenticator: `appboundry:${__EVE_APPLICATION__.id}`,
        issuer: "appboundry",
        principalId: principal.id,
        principalType: principal.type ?? "service",
      }
    : null;
};

function lane(args, invocation) {
  const application = invocation.connection?.application;
  if (typeof application !== "string" || !application) {
    throw Object.assign(new Error("this delivery comes from no connected application"), {
      code: "FORBIDDEN",
    });
  }
  const prefix = `${application}.`;
  if (typeof args.session !== "string" || !args.session.startsWith(prefix)) {
    throw Object.assign(new Error(`session must be "${prefix}<conversation>" (yours)`), {
      code: "INVALID_ARGUMENT",
    });
  }
  return {
    application,
    conversation: args.session.slice(prefix.length),
    durable: true,
    models: "generate",
    scoped: true,
  };
}

function delivery(args, invocation) {
  const application = invocation.connection?.application;
  if (typeof application !== "string" || !application) {
    throw Object.assign(new Error("this delivery comes from no connected application"), {
      code: "FORBIDDEN",
    });
  }
  for (const field of ["session", "conversation"]) {
    if (typeof args[field] !== "string" || !args[field])
      throw Object.assign(new Error(`${field} is required`), { code: "INVALID_ARGUMENT" });
  }
  if (args.session !== `${application}.${args.conversation}`) {
    throw Object.assign(
      new Error(`session must be "${application}.${args.conversation}" (your conversation)`),
      { code: "INVALID_ARGUMENT" },
    );
  }
  return {
    application,
    conversation: args.conversation,
    auth: authOf(invocation, application),
    durable: true,
    models: "generate",
    scoped: true,
  };
}

serve({
  application: __EVE_APPLICATION__,
  functions: {
    "eve:deliver": {
      kind: "action",
      handler: async (args, invocation) =>
        send({
          ...delivery(args, invocation),
          message: await withChanges(String(args.message ?? ""), args.subjects, invocation),
        }),
    },
    "eve:answer": {
      kind: "action",
      handler: (args, invocation) =>
        answer({
          ...delivery(args, invocation),
          answers: Array.isArray(args.answers) ? args.answers : [],
        }),
    },
    ...(__EVE_APPLICATION__.durableWork && {
      "eve:cancel": {
        kind: "action",
        handler: (args, invocation) => {
          const request = lane(args, invocation);
          if (args.conversation !== undefined && args.conversation !== request.conversation) {
            throw Object.assign(
              new Error(
                `session must be "${request.application}.${args.conversation}" (your conversation)`,
              ),
              { code: "INVALID_ARGUMENT" },
            );
          }
          return cancel({ ...request, auth: authOf(invocation, request.application) });
        },
      },
      "eve:resume": {
        kind: "action",
        handler: (args, invocation) => resume(lane(args, invocation)),
      },
    }),
    ...knowledgeFunctions,
    ...definitionFunctions,
  },
  kinds: { send, answer, restore, context: contextTests, probe, fetch: fetchElsewhere },
});
const invoke = globalThis.__abg.invoke;
globalThis.__abg.invoke = (message) => {
  invoke(message);
  globalThis.__startDeferredTimers();
};
