import { cpus, totalmem } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { artifactOf, CHECKOUT, scratch } from "./support.mjs";
import {
  appPrincipal,
  bindings,
  deliverArgs,
  inProcessOperator,
  listen,
  organization,
  provider,
  scriptedModel,
  until,
} from "./support/production.mjs";

const keepalive = setInterval(() => {}, 1 << 30);
const snapshot = process.argv[2] === "snapshot";
const levels = (process.argv[3] ?? "1,10").split(",").map(Number);
const raised = process.argv[4] === "raised";
const mib = (bytes) => Math.round(bytes / 1048576);
const { ArtifactHost, loadArtifact } = await import(
  pathToFileURL(join(CHECKOUT, "packages/appboundry-host/dist/index.js")).href
);
const { path } = await artifactOf("minimal-agent");
const model = scriptedModel();
const repo = await provider();
const org = await organization({ meetings: ["repo.changes.get", "repo.changes.publish"] });

let peakRss = 0;
const sampler = setInterval(() => {
  peakRss = Math.max(peakRss, process.memoryUsage().rss);
}, 100);
const rss = () => mib(process.memoryUsage().rss);

let t = performance.now();
const host = await ArtifactHost.open({
  artifact: await loadArtifact(path),
  stateDir: join(scratch("eve-snapshot-"), "state"),
  jobIntervalMs: 0,
  agentIdleMs: 1_000,
  ...(raised ? { limits: { maxInstances: 48, maxActions: 44 } } : {}),
  guestSnapshot: snapshot,
  ...bindings({ modelUrl: await listen(model.server), providerUrl: repo.url }),
  logger: { info() {}, warn() {}, error() {} },
  authority: org.binding,
});
await org.connect(inProcessOperator(host), "meetings");
const guests = async () => (await host.status()).runtime.guests;
const opened = await guests();
const out = {
  mode: snapshot ? "snapshot" : "cold",
  limits: raised ? "raised (maxInstances 48, maxActions 44)" : "default",
  environment: { node: process.version, cpus: cpus().length, totalMemoryMiB: mib(totalmem()) },
  open: {
    ms: Math.round(performance.now() - t),
    rssMiB: rss(),
    snapshot: opened.snapshot,
  },
  levels: [],
};

const percentile = (values, p) =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))];
let n = 0;
for (const level of levels) {
  globalThis.gc?.();
  const before = rss();
  peakRss = process.memoryUsage().rss;
  const startedBefore = (await guests()).agents.started;
  t = performance.now();
  const deliveries = await Promise.all(
    Array.from({ length: level }, async () => {
      const conversation = `c${n++}`;
      const asked = performance.now();
      const result = await host.call(
        "eve:deliver",
        deliverArgs(conversation, `Person ${conversation} says hello.`),
        { principal: appPrincipal("meetings"), via: "measure" },
      );
      return {
        ms: Math.round(performance.now() - asked),
        error: result.ok ? null : result.error.code,
      };
    }),
  );
  const wallMs = Math.round(performance.now() - t);
  const failed = deliveries.filter((d) => d.error).map((d) => d.error);
  const times = deliveries.filter((d) => !d.error).map((d) => d.ms);
  const stats = await guests();
  const afterTurns = rss();
  const peak = mib(peakRss);
  await until(async () => (await guests()).agents.warm === 0, 300_000);
  globalThis.gc?.();
  await new Promise((r) => setTimeout(r, 500));
  out.levels.push({
    concurrentNewConversations: level,
    wallMs,
    failed,
    requestToReplyMs: times.length
      ? { p50: percentile(times, 0.5), p90: percentile(times, 0.9), max: Math.max(...times) }
      : null,
    instancesStarted: stats.agents.started - startedBefore,
    instanceStartMsMax: stats.agents.startMs.max,
    linearMemoryPerInstanceMiB: mib(stats.peakMemoryBytes),
    allocatedLinearMiB: mib(stats.peakMemoryBytes) * level,
    rssMiB: { before, peak, afterTurns, afterRelease: rss() },
    snapshot: stats.snapshot,
  });
}

clearInterval(sampler);
await host.close();
await org.close();
clearInterval(keepalive);
console.log(JSON.stringify(out, null, 2));
process.exit(0);
