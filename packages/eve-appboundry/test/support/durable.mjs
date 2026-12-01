import { createServer } from "node:http";
import assert from "node:assert/strict";
import { sessionState } from "./production.mjs";

export const NAMES = {
  bob: "Friday",
  carol: "Monday",
  dan: "Tuesday",
  erin: "Wednesday",
  frank: "Thursday",
};
export const text = (content) =>
  typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
export const capitalized = (name) => name[0].toUpperCase() + name.slice(1);
export const answerOf = (name) => `${capitalized(name)} ships ${NAMES[name]}.`;

export function helperModel() {
  const requests = [];
  const childCalls = new Map();
  const childGates = new Map();
  const parentGates = [];
  const firstGates = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    requests.push(request);
    const messages = request.messages;
    const users = messages.filter((m) => m.role === "user").map((m) => text(m.content));
    const first = users.find((u) => u.includes("You are the subagent")) ?? users[0] ?? "";
    const interrupted = users.find((u) => u.includes("interrupted your previous attempt"));
    const visible = messages
      .filter((m) => m.role !== "system")
      .map((m) => text(m.content))
      .join("\n");
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    const say = (content) => send({ choices: [{ index: 0, delta: { content } }] });
    const calls = (list) =>
      send({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: list.map(({ name, args, id }, index) => ({
                index,
                id,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              })),
            },
          },
        ],
      });
    let tool = false;
    const helper = /Summarize (\w+)'s notes/.exec(first)?.[1]?.toLowerCase();
    if (first.includes("You are the subagent") && helper) {
      childCalls.set(helper, (childCalls.get(helper) ?? 0) + 1);
      await childGates.get(helper)?.opened;
      const last = messages.at(-1);
      if (helper === "dan" && interrupted) say(`Dan saw: ${interrupted}`);
      else if (helper === "dan" && last.role !== "tool") {
        tool = true;
        calls([
          {
            name: "repo_changes_get",
            args: { repository: "rkendel1/meetings", number: 13 },
            id: "call_dan_change",
          },
        ]);
      } else if (helper === "dan") say(`Dan saw: ${text(last.content)}`);
      else say(answerOf(helper));
    } else {
      const asked = /Ask helpers: ([\w, ]+)\./.exec(first)?.[1].split(/, */) ?? [];
      const results = [
        ...visible.matchAll(
          /<task_result id="[^"]+" tool="agent" status="(\w+)">([\s\S]*?)<\/task_result>/g,
        ),
      ];
      if (asked.length === 0) say("Heard.");
      else if (results.length >= asked.length && results.length > 0) {
        await parentGates.shift()?.opened;
        say(`Result: ${results.map((r) => `${r[1]}: ${r[2].trim()}`).join(" | ")}`);
      } else if (messages.some((m) => m.role === "tool")) say("Waiting for the helpers.");
      else {
        await firstGates.shift()?.opened;
        tool = true;
        calls(
          asked.map((name) => ({
            name: "agent",
            args: { message: `Summarize ${capitalized(name)}'s notes.` },
            id: `call_${name}`,
          })),
        );
      }
    }
    send({
      choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 3 },
    });
    res.end("data: [DONE]\n\n");
  });
  return { server, requests, childCalls, childGates, parentGates, firstGates };
}

export const factsOf = (lines) => lines.flatMap((line) => line.facts ?? []);
export const ofType = (facts, type) => facts.filter((fact) => fact.type === type);

export async function conversation(state, lane) {
  const stored = await sessionState(state);
  try {
    const docs = stored.byLane(lane);
    const parse = (doc) => (doc.record ? JSON.parse(doc.record) : null);
    const parent = docs.find((doc) => {
      const owner = parse(doc)?.ownerKey;
      return !(owner && typeof owner === "object");
    });
    const children = docs.filter((doc) => doc !== parent);
    return {
      parent: parent && {
        sessionId: parent.sessionId,
        facts: factsOf(stored.lines(parent.sessionId)),
      },
      children: children.map((doc) => ({
        sessionId: doc.sessionId,
        facts: factsOf(stored.lines(doc.sessionId)),
      })),
      docs,
    };
  } finally {
    await stored.close();
  }
}

export function finalReply(facts) {
  const settled = ofType(facts, "turn.settled").at(-1);
  const parts = new Set(settled?.data?.reply ?? []);
  return ofType(facts, "content.completed")
    .filter((fact) => fact.data.phase === "reply" && parts.has(fact.data.partId))
    .map((fact) => fact.data.value)
    .join("");
}

export function assertExactlyOnce({ parent, children }, helpers, model) {
  const calls = ofType(parent.facts, "call.requested").filter(
    (f) => f.data.capability?.kind === "agent",
  );
  for (const call of calls) {
    const id = call.data.callId;
    assert.equal(
      ofType(parent.facts, "call.requested").filter((f) => f.data.callId === id).length,
      1,
      `${id} is requested once`,
    );
    assert.ok(
      ofType(parent.facts, "call.started").filter((f) => f.data.callId === id).length <= 1,
      `${id} starts at most once`,
    );
    assert.equal(
      ofType(parent.facts, "call.settled").filter((f) => f.data.callId === id).length,
      1,
      `${id} settles once`,
    );
  }
  assert.equal(ofType(parent.facts, "task.started").length, helpers.length, "one task per helper");
  assert.equal(children.length, helpers.length, "one child session per helper");
  let recorded = 0;
  for (const child of children) {
    assert.equal(
      ofType(child.facts, "delivery.admitted").length,
      1,
      "each child receives its task once",
    );
    assert.equal(ofType(child.facts, "turn.settled").length, 1, "each child's turn settles once");
    const started = ofType(child.facts, "model.started").map((f) => f.data.runId);
    const settled = ofType(child.facts, "model.settled");
    assert.deepEqual(
      settled.map((f) => f.data.runId),
      [...new Set(started)],
      "each recorded model run settles once",
    );
    assert.ok(
      settled.every((f) => f.data.outcome === "abandoned" || f.data.outcome === "completed"),
      `each model run is completed, or abandoned by a host death (${settled.map((f) => f.data.outcome).join(", ")})`,
    );
    const [reply] = ofType(child.facts, "turn.settled").at(-1).data.reply ?? [];
    assert.equal(
      settled.at(-1)?.data.outcome === "completed" &&
        reply?.startsWith(`${settled.at(-1).data.runId}.`),
      true,
      "the child's reply comes from its last model run",
    );
    recorded += started.length;
  }
  const childModelCalls = helpers.reduce((sum, name) => sum + (model.childCalls.get(name) ?? 0), 0);
  assert.ok(childModelCalls >= helpers.length, "every child called its model");
  assert.equal(
    childModelCalls,
    recorded,
    `every model call a child made is recorded in its stream (${childModelCalls} calls, ${recorded} recorded)`,
  );
}
