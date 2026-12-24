import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { artifactOf, cleanup, needsAppBoundry, scratch } from "./support.mjs";
import {
  bindings,
  closeServers,
  deliverArgs,
  hostProcess,
  listen,
  organization,
  provider,
  scriptedModel,
} from "./support/production.mjs";

describe(
  "whom AppBoundry's host sends eve's capability calls and their credential to",
  { skip: needsAppBoundry, timeout: 900_000 },
  () => {
    let artifact;
    let modelUrl;
    let org;
    let host;
    before(async () => {
      artifact = (await artifactOf("minimal-agent")).path;
      modelUrl = await listen(scriptedModel().server);
      org = await organization({ meetings: ["repo.changes.get"] });
      await org.grant("user:alice", ["repo.changes.get"]);
    });
    afterEach(async () => {
      await host?.close();
      host = undefined;
    });
    after(async () => {
      await org?.close();
      await closeServers();
      cleanup();
    });
    const about = async (change) => {
      const result = await host.call(
        "eve:deliver",
        deliverArgs("weekly", `Alice asks about change ${change}.`, {
          assertion: org.assertion("meetings", "user:alice"),
        }),
      );
      assert.equal(result.ok, true, JSON.stringify(result.error));
      return result.value.reply;
    };
    async function ask(repo, number, change = (config) => config) {
      host = hostProcess({
        artifact,
        state: join(scratch("eve-state-"), "state"),
        ...change({
          ...bindings({ modelUrl, providerUrl: repo.url }),
          authority: org.binding,
        }),
      });
      await host.ready;
      await org.connect(host.operator, "meetings");
      return about(number);
    }
    const withoutOptIn = ({ insecureLoopback: _, ...binding }) => binding;
    const credentialed = (repo) => repo.requests.filter((r) => r.credential);

    it("asks a private provider who it is before it sends the credential, then calls it", async () => {
      const repo = await provider();
      assert.match(await ask(repo, 7), /"merged":true/);
      assert.deepEqual(
        repo.received.map((r) => r.input.number),
        [7],
      );
      const named = repo.requests.findIndex((r) => r.path === "/api/session");
      const trusted = repo.requests.findIndex((r) => r.credential);
      assert.ok(named >= 0 && named < trusted, JSON.stringify(repo.requests));
    });

    it("sends no credential to an address that names another application", async () => {
      const repo = await provider({ identity: "someone-else" });
      assert.match(await ask(repo, 7), /"code":"PROVIDER_MISMATCH"/);
      assert.ok(repo.requests.length > 0, "it was asked who it is");
      assert.deepEqual(credentialed(repo), []);
      assert.deepEqual(repo.received, []);
    });

    it("sends no credential to a private provider that does not say who it is", async () => {
      const repo = await provider({ identity: null });
      assert.match(await ask(repo, 7), /"code":"UNAVAILABLE".*its identity is unverified/);
      assert.ok(repo.requests.length > 0, "it was asked who it is");
      assert.deepEqual(credentialed(repo), []);
      assert.deepEqual(repo.received, []);
    });

    it("contacts no plain HTTP provider whose binding does not opt in", async () => {
      const repo = await provider();
      const reply = await ask(repo, 7, (config) => ({
        ...config,
        capabilityBindings: config.capabilityBindings.map(withoutOptIn),
      }));
      assert.match(reply, /"code":"INSECURE_TRANSPORT"/);
      assert.deepEqual(repo.requests, []);
    });

    it("runs nothing when AuthBoundry is bound over plain HTTP without the opt-in", async () => {
      const repo = await provider();
      const reply = await ask(repo, 7, (config) => ({
        ...config,
        authority: withoutOptIn(config.authority),
      }));
      assert.match(reply, /"code":"INSECURE_TRANSPORT"/);
      assert.deepEqual(repo.requests, []);
    });

    it("sends every call under a key of its own, also when the model repeats a call id", async () => {
      const repo = await provider();
      assert.match(await ask(repo, "7 with call id same"), /"merged":true/);
      assert.match(await about("8 with call id same"), /"number":8/);
      const keys = repo.received.map((r) => r.key);
      assert.equal(new Set(keys).size, 2, JSON.stringify(keys));
      assert.deepEqual((await host.outbound()).map((r) => r.idempotencyKey).sort(), keys.sort());
    });

    it("returns the provider's own error code to the model, and records the call as failed", async () => {
      const repo = await provider();
      assert.match(await ask(repo, 404), /"code":"NOT_FOUND".*There is no change 404/);
      const [call] = await host.outbound();
      assert.equal(call.state, "failed");
      assert.equal(call.attempts.length, 1);
      assert.equal(call.attempts[0].error.code, "NOT_FOUND");
      assert.ok(call.attempts[0].authority.decisionId, "AuthBoundry's decision is on the record");
    });
  },
);
