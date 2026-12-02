import { cpus, totalmem } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { artifactOf, CHECKOUT, scratch } from "./support.mjs";
import { text } from "./support/durable.mjs";
import {
  appPrincipal,
  bindings,
  deliverArgs,
  gate,
  inProcessOperator,
  listen,
  organization,
  provider,
  scriptedModel,
  until,
} from "./support/production.mjs";

const keepalive = setInterval(() => {}, 1 << 30);
const snapshot = process.argv[2] === "snapshot";
const mib = (bytes) => Math.round(bytes / 1048576);
const { ArtifactHost, loadArtifact } = await import(
  pathToFileURL(join(CHECKOUT, "packages/appboundry-host/dist/index.js")).href
);
const { path } = await artifactOf("minimal-agent");
const model = scriptedModel();
const repo = await provider();
const org = await organization({ meetings: ["repo.changes.get", "repo.changes.publish"] });
const host = await ArtifactHost.open({
  artifact: await loadArtifact(path),
  stateDir: join(scratch("eve-idle-"), "state"),
  jobIntervalMs: 0,
  agentIdleMs: 1_000,
  limits: { maxInstances: 48, maxActions: 44 },
  guestSnapshot: snapshot,
  ...bindings({ modelUrl: await listen(model.server), providerUrl: repo.url }),
  logger: { info() {}, warn() {}, error() {} },
  authority: org.binding,
});
await org.connect(inProcessOperator(host), "meetings");
const guests = async () => (await host.status()).runtime.guests;
const settle = async () => {
  await until(async () => (await guests()).agents.warm === 0, 300_000);
  globalThis.gc?.();
  await new Promise((r) => setTimeout(r, 500));
  return mib(process.memoryUsage().rss);
};
const deliver = async (conversation, message) => {
  const asked = performance.now();
  const result = await host.call("eve:deliver", deliverArgs(conversation, message), {
    principal: appPrincipal("meetings"),
    via: "measure",
  });
  return {
    ms: Math.round(performance.now() - asked),
    error: result.ok ? null : result.error.code,
    start: result.ok ? (result.value.start ?? null) : null,
  };
};
const percentile = (values, p) =>
  values.length
    ? [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))]
    : null;
const summary = (rows) => {
  const ok = rows.filter((r) => !r.error);
  return {
    failed: rows.filter((r) => r.error).map((r) => r.error),
    requestToReplyMs: {
      p50: percentile(
        ok.map((r) => r.ms),
        0.5,
      ),
      max: percentile(
        ok.map((r) => r.ms),
        1,
      ),
    },
    restoreMsMax: percentile(
      ok.map((r) => r.start?.restoreMs ?? 0),
      1,
    ),
  };
};
const conversations = Array.from({ length: 40 }, (_, i) => `c${i}`);
const greeting = (c) => `Person ${c} says hello.`;

const out = {
  mode: snapshot ? "snapshot" : "cold",
  environment: { node: process.version, cpus: cpus().length, totalMemoryMiB: mib(totalmem()) },
  idleRssMiB: {},
  resume: {},
};
out.idleRssMiB.none = await settle();
for (const [from, to] of [
  [0, 1],
  [1, 10],
  [10, 40],
]) {
  for (let i = from; i < to; i += 8)
    await Promise.all(
      conversations.slice(i, Math.min(to, i + 8)).map((c) => deliver(c, greeting(c))),
    );
  out.idleRssMiB[`${to} conversations, all idle`] = await settle();
}

const held = gate();
model.gates.set("hold", held);
const startedBefore = (await guests()).agents.started;
const active = conversations.slice(0, 5).map((c) => deliver(c, `Person ${c} asks to hold.`));
await until(async () => (await guests()).agents.started - startedBefore >= 5, 120_000);
await new Promise((r) => setTimeout(r, 1_500));
out.idleRssMiB["5 active, 35 idle"] = mib(process.memoryUsage().rss);
held.open();
await Promise.all(active);
model.gates.delete("hold");
await settle();

for (const count of [1, 10, 40]) {
  const picked = conversations.slice(40 - count);
  const asked = model.requests.length;
  const rows = await Promise.all(picked.map((c) => deliver(c, `Person ${c} is back.`)));
  const seen = model.requests.slice(asked).map((r) =>
    r.messages
      .filter((m) => m.role === "user")
      .map((m) => text(m.content))
      .join("\n"),
  );
  const remembered = picked.filter((c) =>
    seen.some((s) => s.includes(greeting(c)) && s.includes(`Person ${c} is back.`)),
  ).length;
  out.resume[`${count} idle conversations at once`] = {
    ...summary(rows),
    rememberedEarlierTurn: `${remembered}/${count}`,
    idleRssAfterMiB: await settle(),
  };
}
out.snapshot = (await guests()).snapshot;

await host.close();
await org.close();
clearInterval(keepalive);
console.log(JSON.stringify(out, null, 2));
process.exit(0);
