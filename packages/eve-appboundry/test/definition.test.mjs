import { cpSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { produce } from "../src/produce.mjs";
import {
  CHECKOUT,
  ENGINE,
  PACKAGE,
  cleanup,
  fixture,
  needsAppBoundry,
  scratch,
} from "./support.mjs";
import {
  appPrincipal,
  bindings,
  closeServers,
  deliverArgs as baseDeliverArgs,
  hostProcess,
  listen,
  organization,
  provider,
} from "./support/production.mjs";

const AUDITOR = { id: "user:audrey", type: "user", roles: ["auditor"] };
const text = (content) =>
  typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");

function model() {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    requests.push(request);
    const last = request.messages.at(-1);
    const users = request.messages.filter((m) => m.role === "user").map((m) => text(m.content));
    const asked = users.at(-1) ?? "";
    const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    const call = (name, args) =>
      send({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: `call_${requests.length}`,
                  type: "function",
                  function: { name, arguments: JSON.stringify(args) },
                },
              ],
            },
          },
        ],
      });
    res.writeHead(200, { "content-type": "text/event-stream" });
    let tool = last.role !== "tool";
    const remembered = /remember (\S+) (\S+) (\S+)/.exec(asked);
    if (!tool)
      send({ choices: [{ index: 0, delta: { content: `Result: ${text(last.content)}` } }] });
    else if (/change (\d+)/.test(asked))
      call("repo_changes_get", {
        repository: "rkendel1/meetings",
        number: Number(/change (\d+)/.exec(asked)[1]),
      });
    else if (remembered)
      call("knowledge_propose", {
        subject: remembered[1],
        attribute: remembered[2],
        value: remembered[3],
      });
    else if (/delete/.test(asked)) call("repo_admin_delete", { repository: "rkendel1/meetings" });
    else {
      tool = false;
      send({ choices: [{ index: 0, delta: { content: `Heard: ${users.join(" | ")}` } }] });
    }
    send({
      choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 3 },
    });
    res.end("data: [DONE]\n\n");
  });
  return {
    server,
    requests,
    system: (i) =>
      requests[i].messages
        .filter((m) => m.role === "system")
        .map((m) => text(m.content))
        .join("\n"),
  };
}

const TOOL = (description, capability, properties) =>
  [
    'import { defineTool } from "eve/tools";',
    'import { invokeCapability } from "../lib/capability.ts";',
    "export default defineTool({",
    `  description: ${JSON.stringify(description)},`,
    `  inputSchema: ${JSON.stringify({ type: "object", additionalProperties: false, properties, required: Object.keys(properties) })},`,
    `  execute: async (input, ctx) => await invokeCapability(${JSON.stringify(capability)}, input, \`\${ctx.session.id}:\${ctx.callId}\`),`,
    "});",
    "",
  ].join("\n");

const edits = {
  r1: (root) =>
    writeFileSync(
      join(root, "tools/knowledge_propose.ts"),
      TOOL("Records an inference about the organization.", "knowledge.propose", {
        subject: { type: "string" },
        attribute: { type: "string" },
        value: { type: "string" },
      }),
    ),
  r2: (root) => {
    edits.r1(root);
    writeFileSync(
      join(root, "instructions.md"),
      `${readFileSync(join(root, "instructions.md"), "utf8")}\nState which tool answered.\n`,
    );
  },
  r2impl: (root) => {
    edits.r2(root);
    const lib = join(root, "lib/capability.ts");
    writeFileSync(
      lib,
      readFileSync(lib, "utf8").replace(
        '"content-type": "application/json"',
        '"content-type": "application/json", accept: "application/json"',
      ),
    );
  },
  r3: (root) => {
    edits.r2(root);
    writeFileSync(
      join(root, "tools/repo_admin_delete.ts"),
      TOOL("Deletes a repository.", "repo.admin.delete", { repository: { type: "string" } }),
    );
    const declaration = JSON.parse(readFileSync(join(root, "appboundry.json"), "utf8"));
    declaration.requires.push({
      name: "repo.admin.delete",
      versions: "1",
      purpose: "Deletes a repository",
    });
    writeFileSync(join(root, "appboundry.json"), JSON.stringify(declaration));
  },
  unavailable: (root) =>
    writeFileSync(
      join(root, "agent.ts"),
      'import { defineAgent } from "eve";\nexport default defineAgent({ model: "anthropic/claude-sonnet-5" });\n',
    ),
};

function build(name) {
  const work = scratch("eve-definition-");
  symlinkSync(join(PACKAGE, "node_modules"), join(work, "node_modules"));
  const root = join(work, "agent");
  cpSync(fixture("minimal-agent"), root, {
    recursive: true,
    filter: (src) => !src.includes("/.eve"),
  });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "org-eve-agent", private: true, type: "module" }),
  );
  edits[name](root);
  return produce({ appRoot: root, engine: ENGINE, out: join(work, `${name}.app`) });
}

async function readState(state, collections) {
  const { openState } = await import(
    pathToFileURL(join(CHECKOUT, "packages/appboundry-host/dist/index.js")).href
  );
  const opened = openState(state, "org-eve");
  try {
    const read = async (collection) => (await opened.db.query({ collection, limit: 1000 })).records;
    return Object.fromEntries(await Promise.all(collections.map(async (c) => [c, await read(c)])));
  } finally {
    await opened.db.close();
  }
}

const ok = (result) => {
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.value;
};

describe(
  "the agent's definition, apart from its identity and its implementation",
  { skip: needsAppBoundry, timeout: 1_800_000 },
  () => {
    const built = {};
    let org;
    let grant;
    let first;
    let second;
    let repo;
    let otherRepo;
    let config;
    const alice = () => org.assertion("meetings", "user:alice");
    const deliverArgs = (conversation, message) =>
      baseDeliverArgs(conversation, message, { assertion: alice() });
    const serve = async (name, overrides = {}) => {
      const host = hostProcess({ ...config, artifact: built[name].path, ...overrides });
      await host.ready;
      return host;
    };

    before(async () => {
      for (const name of ["r1", "r2", "r2impl", "r3"]) built[name] = await build(name);
      org = await organization({ meetings: ["repo.changes.get", "repo.changes.publish"] });
      grant = await org.grant("user:alice", ["repo.changes.get", "repo.changes.publish"]);
      first = model();
      second = model();
      repo = await provider();
      otherRepo = await provider();
      config = {
        state: join(scratch("eve-state-"), "state"),
        ...bindings({ modelUrl: await listen(first.server), providerUrl: repo.url }),
        authority: org.binding,
      };
    });
    after(async () => {
      await org?.close();
      await closeServers();
      cleanup();
    });

    it("gives a definition its own revision: the same intent built differently keeps it, other intent changes it", () => {
      const revision = (name) => built[name].report.definition.revision;
      const module = (name) => built[name].manifest.module.sha256;
      assert.match(revision("r1"), /^sha256:[0-9a-f]{64}$/);
      assert.notEqual(revision("r1"), revision("r2"));
      assert.equal(
        revision("r2impl"),
        revision("r2"),
        "a change to a tool's code is not a change to the definition",
      );
      assert.notEqual(module("r2impl"), module("r2"));
      const definition = built.r2.report.definition.document;
      assert.match(definition.agent.instructions[0].content, /State which tool answered\./);
      assert.deepEqual(
        definition.agent.tools.map((t) => t.name),
        ["knowledge_propose", "repo_changes_get", "repo_changes_publish"],
      );
      assert.deepEqual(
        definition.agent.subagents.map((s) => s.name),
        ["researcher"],
      );
      assert.equal(definition.agent.model, "anthropic/claude-sonnet-5");
      const text = JSON.stringify(definition);
      assert.ok(
        !/eve@|\/tmp\/|node_modules/.test(text),
        "it names no runtime version and no build path",
      );
    });

    let session;
    let r1;
    it("records the definition an installation serves, and the agent's evidence cites it", async () => {
      const host = await serve("r1");
      await org.connect(host.operator, "meetings");
      const hello = ok(
        await host.call("eve:deliver", deliverArgs("weekly-sync", "Alice says hello.")),
      );
      assert.equal(hello.definition, built.r1.report.definition.revision);
      session = hello.sessionId;
      ok(await host.call("eve:deliver", deliverArgs("weekly-sync", "Alice asks about change 7.")));
      ok(
        await host.call(
          "eve:deliver",
          deliverArgs("weekly-sync", "Please remember project:atlas owner person:alice."),
        ),
      );
      await host.close();
      const state = await readState(config.state, [
        "eve_definitions",
        "knowledge_claims",
        "_appboundry_outbound",
      ]);
      [r1] = state.eve_definitions;
      assert.equal(state.eve_definitions.length, 1);
      assert.deepEqual(
        { seq: r1.seq, revision: r1.revision, previous: r1.previous },
        { seq: 1, revision: built.r1.report.definition.revision, previous: null },
      );
      assert.deepEqual(r1.definition, built.r1.report.definition.document);
      const [inferred] = state.knowledge_claims;
      assert.equal(inferred.basis, "inferred");
      assert.equal(inferred.provenance.kind, "agent");
      assert.equal(inferred.provenance.definition, r1.revision);
      const [called] = state._appboundry_outbound;
      assert.ok(called.createdAt >= r1.servedFrom);
    });

    it("changes the definition under the same identity: the conversation, its authority and its history continue", async () => {
      const host = await serve("r2");
      const back = ok(await host.call("eve:deliver", deliverArgs("weekly-sync", "Alice is back.")));
      assert.equal(back.sessionId, session);
      assert.equal(
        back.reply,
        "Heard: Alice says hello. | Alice asks about change 7. | Please remember project:atlas owner person:alice. | Alice is back.",
      );
      assert.equal(back.definition, built.r2.report.definition.revision);
      assert.match(first.system(first.requests.length - 1), /State which tool answered\./);
      assert.doesNotMatch(first.system(0), /State which tool answered\./);
      const looked = ok(
        await host.call("eve:deliver", deliverArgs("weekly-sync", "Alice asks about change 8.")),
      );
      assert.match(looked.reply, /"merged":true/, "alice's delegation still authorizes the call");
      await host.close();
      const state = await readState(config.state, [
        "eve_definitions",
        "_appboundry_state",
        "_appboundry_outbound",
        "_appboundry_agent_connections",
      ]);
      const [, r2] = state.eve_definitions.sort((a, b) => a.seq - b.seq);
      assert.deepEqual({ seq: r2.seq, previous: r2.previous }, { seq: 2, previous: r1.revision });
      assert.equal(state._appboundry_state[0].incarnation, 1);
      assert.equal(state._appboundry_agent_connections.length, 1);
      const [beforeChange, afterChange] = state._appboundry_outbound.sort((a, b) =>
        a.createdAt.localeCompare(b.createdAt),
      );
      assert.ok(
        beforeChange.createdAt < r2.servedFrom && afterChange.createdAt >= r2.servedFrom,
        "each call falls in the interval of the definition it ran under",
      );
    });

    it("lets an auditor read what the agent is and was told to do, and no one else", async () => {
      const host = await serve("r2");
      const now = ok(await host.call("eve:definition", {}, AUDITOR));
      assert.equal(now.serving, built.r2.report.definition.revision);
      assert.deepEqual(now.definition, built.r2.report.definition.document);
      assert.deepEqual(
        now.history.map((h) => [h.seq, h.previous]),
        [
          [2, r1.revision],
          [1, null],
        ],
      );
      const then = ok(await host.call("eve:definition", { revision: r1.revision }, AUDITOR));
      assert.deepEqual(then.definition, built.r1.report.definition.document);
      const unknown = await host.call(
        "eve:definition",
        { revision: `sha256:${"0".repeat(64)}` },
        AUDITOR,
      );
      assert.equal(unknown.error?.code, "NOT_FOUND");
      const app = await host.call("eve:definition", {}, appPrincipal("meetings"));
      assert.equal(app.error?.code, "FORBIDDEN");
      await host.close();
    });

    it("records a new implementation of the same definition as no change, and a rollback as its own change", async () => {
      let host = await serve("r2impl");
      ok(await host.call("eve:deliver", deliverArgs("weekly-sync", "Alice asks again.")));
      await host.close();
      assert.equal((await readState(config.state, ["eve_definitions"])).eve_definitions.length, 2);
      host = await serve("r1");
      const rolledBack = ok(
        await host.call("eve:deliver", deliverArgs("weekly-sync", "Alice checks the rollback.")),
      );
      assert.equal(rolledBack.sessionId, session);
      assert.equal(rolledBack.definition, r1.revision);
      await host.close();
      const records = (await readState(config.state, ["eve_definitions"])).eve_definitions.sort(
        (a, b) => a.seq - b.seq,
      );
      assert.deepEqual(
        records.map((r) => [r.seq, r.revision, r.previous]),
        [
          [1, r1.revision, null],
          [2, built.r2.report.definition.revision, r1.revision],
          [3, r1.revision, built.r2.report.definition.revision],
        ],
      );
    });

    it("replaces the model and a capability's provider only through the deployment's bindings, under the same definition", async () => {
      const swapped = bindings({
        modelUrl: await listen(second.server),
        providerUrl: otherRepo.url,
      });
      const host = await serve("r1", {
        modelBinding: { ...swapped.modelBinding, model: "other-model" },
        capabilityBindings: swapped.capabilityBindings,
      });
      const looked = ok(
        await host.call("eve:deliver", deliverArgs("weekly-sync", "Alice asks about change 9.")),
      );
      assert.equal(looked.sessionId, session);
      assert.equal(looked.definition, r1.revision);
      assert.ok(
        second.requests.length > 0 && second.requests.every((r) => r.model === "other-model"),
      );
      assert.deepEqual(
        otherRepo.received.map((r) => r.input.number),
        [9],
      );
      assert.ok(repo.received.every((r) => r.input.number !== 9));
      await host.close();
      const state = await readState(config.state, ["eve_definitions", "_appboundry_model_calls"]);
      assert.equal(state.eve_definitions.length, 3, "a binding is deployment, not definition");
      assert.ok(state._appboundry_model_calls.some((c) => c.model === "other-model"));
    });

    it("gains no authority from a definition: a capability it newly requires runs nowhere, bound or not", async () => {
      const unbound = await serve("r3");
      const refused = ok(
        await unbound.call(
          "eve:deliver",
          deliverArgs("weekly-sync", "Alice asks to delete the repository."),
        ),
      );
      assert.match(refused.reply, /CAPABILITY_UNAVAILABLE|No provider is bound/);
      await unbound.close();
      const bound = await serve("r3", {
        capabilityBindings: [
          ...config.capabilityBindings,
          {
            ...config.capabilityBindings[0],
            capability: "repo.admin.delete",
            grant: { id: "g-admin" },
          },
        ],
      });
      const notConnected = ok(
        await bound.call(
          "eve:deliver",
          deliverArgs("weekly-sync", "Alice asks to delete it again."),
        ),
      );
      assert.match(
        notConnected.reply,
        /CAPABILITY_NOT_CONNECTED|not a capability meetings contributes/,
      );
      await bound.close();
      assert.ok(
        [...repo.received, ...otherRepo.received].every(
          (r) => r.capability !== "repo.admin.delete",
        ),
      );
      await org.revoke(grant.id);
      const revoked = await serve("r1");
      const denied = ok(
        await revoked.call(
          "eve:deliver",
          deliverArgs("weekly-sync", "Alice asks about change 10."),
        ),
      );
      assert.doesNotMatch(
        denied.reply,
        /"merged":true/,
        "a revocation holds across every definition",
      );
      await revoked.close();
      assert.ok(repo.received.every((r) => r.input.number !== 10));
    });

    it("refuses an invalid definition before anything is served, and leaves the installation as it was", async () => {
      await assert.rejects(build("unavailable"), (error) => error.code === "TOOL_UNAVAILABLE");
      const records = (await readState(config.state, ["eve_definitions"])).eve_definitions;
      assert.equal(records.length, 5);
    });
  },
);
