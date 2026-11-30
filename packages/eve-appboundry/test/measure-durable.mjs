import { join } from "node:path";
import { artifactOf, cleanup, scratch } from "./support.mjs";
import {
  bindings,
  closeServers,
  deliverArgs,
  gate,
  hostProcess,
  listen,
  organization,
  provider,
  sessionState,
  until,
} from "./support/production.mjs";
import { conversation, helperModel } from "./support/durable.mjs";

const mb = (bytes) => Math.round((bytes / 1048576) * 10) / 10;
const org = await organization({ meetings: ["repo.changes.get"] });
await org.grant("user:alice", ["repo.changes.get"]);
const { path: artifact } = await artifactOf("child-agent");
const repo = await provider();
const ask = (conversation, helpers) =>
  deliverArgs(conversation, helpers.length ? `Ask helpers: ${helpers.join(", ")}.` : "Hello.", {
    assertion: org.assertion("meetings", "user:alice"),
  });
const results = {};

async function deployment(extra = {}) {
  const model = helperModel();
  const config = {
    artifact,
    state: join(scratch("eve-measure-durable-"), "state"),
    ...bindings({ modelUrl: await listen(model.server), providerUrl: repo.url }),
    authority: org.binding,
    agentIdleMs: 60_000,
    agentResumeMs: 200,
    ...extra,
  };
  const start = async () => {
    const t = performance.now();
    const host = hostProcess(config);
    await host.ready;
    return { host, readyMs: Math.round(performance.now() - t) };
  };
  const { host } = await start();
  await org.connect(host.operator, "meetings");
  return { model, config, start, host };
}
const timed = async (work) => {
  const t = performance.now();
  const value = await work();
  return { ms: Math.round(performance.now() - t), value };
};
const rss = async (host) => mb((await host.memory()).rss);
const settled = (host) => until(async () => (await host.obligations()).length === 0, 300_000);

{
  const { host, config } = await deployment();
  results.idleHostRssMB = await rss(host);
  const cold = await timed(() => host.call("eve:deliver", ask("baseline", [])));
  const warm = await timed(() => host.call("eve:deliver", ask("baseline", [])));
  const one = await timed(() => host.call("eve:deliver", ask("one", ["bob"])));
  const four = await timed(() =>
    host.call("eve:deliver", ask("four", ["bob", "carol", "erin", "frank"])),
  );
  for (const r of [cold, warm, one, four])
    if (!r.value.ok) throw new Error(JSON.stringify(r.value.error));
  const status = await host.status();
  results.delivery = {
    coldStartFirstDeliveryMs: cold.ms,
    warmNoChildMs: warm.ms,
    warmOneChildMs: one.ms,
    warmFourChildrenMs: four.ms,
    perChildMsApprox: Math.round((four.ms - warm.ms) / 4),
    laneStartMs: status.agents.startMs,
    guestPeakMB: mb(status.peakMemoryBytes),
    rssWithWarmLanesMB: await rss(host),
    warmInstances: status.agents.warm,
  };
  await host.close();
  const stored = await sessionState(config.state);
  const lane = (name) => stored.byLane(`meetings.${name}`);
  const sizes = (docs) =>
    docs.map((doc) => ({
      lines: stored.lineCount(doc.sessionId),
      recordBytes: doc.record?.length ?? 0,
    }));
  results.storage = {
    noChild: sizes(lane("baseline")),
    oneChild: sizes(lane("one")),
    fourChildren: sizes(lane("four")),
  };
  await stored.close();
  const four4 = await conversation(config.state, "meetings.four");
  results.storage.childLinesEach = four4.children.map((c) => c.facts.length);
}

{
  const { host, model } = await deployment({ agentIdleMs: 0, limits: { maxActionMs: 8_000 } });
  const bob = gate();
  model.childGates.set("bob", bob);
  const exhausted = await host.call("eve:deliver", ask("pending", ["bob"]));
  const [obligation] = await host.obligations();
  const status = await host.status();
  results.pendingWork = {
    deliveryOutcome: exhausted.ok ? "ok" : exhausted.error.code,
    obligationRecordBytes: JSON.stringify(obligation).length,
    warmInstancesWhilePending: status.agents.warm,
    rssWhilePendingNoInstanceMB: await rss(host),
  };
  await until(() => (model.childCalls.get("bob") ?? 0) >= 2, 120_000);
  results.pendingWork.rssWhileResumeRunsMB = await rss(host);
  const resumed = await timed(async () => {
    bob.open();
    await settled(host);
  });
  const after = await host.status();
  results.pendingWork.resumeAfterChildAnswersMs = resumed.ms;
  results.pendingWork.materializationStartMs = after.agents.startMs.last;
  results.pendingWork.instancesStarted = after.agents.started;
  await new Promise((r) => setTimeout(r, 1_000));
  results.pendingWork.rssAfterSettledMB = await rss(host);
  results.pendingWork.warmAfterSettled = (await host.status()).agents.warm;
  await host.close();
}

{
  const { host, model, start } = await deployment();
  const bob = gate();
  model.childGates.set("bob", bob);
  void host.call("eve:deliver", ask("restart", ["bob"]));
  await until(() => (model.childCalls.get("bob") ?? 0) >= 1, 120_000);
  await host.kill();
  bob.open();
  const { host: second, readyMs } = await start();
  const recovered = await timed(() => settled(second));
  results.restart = {
    hostReadyMs: readyMs,
    readyToSettledMs: recovered.ms,
    laneStartMs: (await second.status()).agents.startMs.last,
  };
  await second.close();
}

{
  const { host } = await deployment({ agentIdleMs: 2_000 });
  await host.call("eve:deliver", ask("reclaim", ["bob"]));
  const warm = await rss(host);
  await until(async () => (await host.status()).agents.warm === 0, 30_000);
  await new Promise((r) => setTimeout(r, 1_000));
  results.reclaim = { rssWarmAfterCompletionMB: warm, rssAfterReleaseMB: await rss(host) };
  await host.close();
}

{
  const { host } = await deployment();
  const lanes = ["a", "b", "c", "d"];
  const all = await timed(() =>
    Promise.all(lanes.map((l) => host.call("eve:deliver", ask(`lane-${l}`, ["bob", "carol"])))),
  );
  const status = await host.status();
  results.concurrency = {
    lanes: lanes.length,
    childrenTotal: lanes.length * 2,
    allOk: all.value.every((r) => r.ok),
    ms: all.ms,
    warmInstances: status.agents.warm,
    guestPeakMB: mb(status.peakMemoryBytes),
    rssMB: await rss(host),
  };
  await host.close();
}

console.log(JSON.stringify(results, null, 2));
await closeServers();
await org.close();
cleanup();
process.exit(0);
