import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { Client } from "../../src/client/client.js";
import { ClientError } from "../../src/client/client-error.js";
import { LiveDelegate } from "../../src/client/live-delegate.js";
import type { SessionStreamEvent } from "../../src/protocol/session-event.js";
import { buildApplication } from "../../src/internal/nitro/host.js";
import { materializeScenarioApp } from "../../src/internal/testing/scenario-app.js";
import { startPackagedEveStart, withoutVercelEnv } from "./eve-start-harness.js";

const AUTHBOUNDRY_LOCAL = process.env.AUTHBOUNDRY_LOCAL;
const AUTHBOUNDRY_CLI_PATH = process.env.AUTHBOUNDRY_CLI_PATH;
const ADMIN_SECRET = "scenario-admin-secret-0123456789abcdef0123";
const CAPABILITIES = ["capture.microphone", "capture.camera"];

let app: Awaited<ReturnType<typeof materializeScenarioApp>>;
let root: string;

describe.runIf(AUTHBOUNDRY_LOCAL && AUTHBOUNDRY_CLI_PATH)(
  "capture consent decided by a real AuthBoundry authority",
  () => {
    beforeAll(async () => {
      vi.stubEnv("EVE_MOCK_AUTHORED_MODELS", "");
      vi.stubEnv("NODE_ENV", "production");
      root = await mkdtemp(join(tmpdir(), "eve-live-consent-"));
      try {
        app = await materializeScenarioApp({
          name: "live-consent-authboundry",
          installDependencies: true,
          files: {
            "agent/agent.ts": `import { defineAgent } from "eve";
import { mockModel } from "eve/evals";
export default defineAgent({ model: mockModel(async () => "Heard you."), modelContextWindowTokens: 32_000 });`,
            "agent/instructions.md": "Listen.\n",
            "agent/channels/eve.ts": `import { extractBearerToken } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";
const authority = process.env.AUTHBOUNDRY_URL!;
async function decide(capability: string, onBehalfOf: string, delegationId: string, sessionId: string, observationId: string) {
  const response = await fetch(authority + "/_authboundry/authorize/check", {
    body: JSON.stringify({
      application_id: process.env.AUTHBOUNDRY_APPLICATION,
      capability,
      context: { observation_id: observationId },
      delegation_id: delegationId,
      enforcement_point: "eve.observationAccess",
      mode: "enforce",
      on_behalf_of: onBehalfOf,
      resource: { id: sessionId, type: "live-session" },
    }),
    headers: {
      "content-type": "application/json",
      "x-authboundry-agent-credential": process.env.AUTHBOUNDRY_AGENT_CREDENTIAL!,
      "x-authboundry-check-credential": process.env.AUTHBOUNDRY_CHECK_CREDENTIAL!,
    },
    method: "POST",
    signal: AbortSignal.timeout(5_000),
  });
  if (response.status >= 500) throw new Error("AuthBoundry could not decide (" + response.status + ")");
  const body = await response.json();
  return body.decision === "allow";
}
export default eveChannel({
  observationAccess: async ({ caller, observations, sessionId }) => {
    for (const observation of observations) {
      if (observation.consentId === undefined) return false;
      const allowed = await decide("capture." + observation.source, "user:" + caller.principalId, observation.consentId, sessionId, observation.id);
      if (!allowed) return false;
    }
    return true;
  },
  auth: [
    (request) => {
      const person = extractBearerToken(request.headers.get("authorization"));
      if (!person) return null;
      return { attributes: {}, authenticator: "live", issuer: "live", principalId: person, principalType: "user" };
    },
  ],
});`,
          },
        });
        await buildApplication(app.appRoot, { skipSandboxPrewarm: true });
      } finally {
        vi.unstubAllEnvs();
      }
    }, 300_000);

    afterAll(async () => {
      await app?.cleanup();
      await rm(root, { force: true, recursive: true });
    });

    it("accepts words only under a live grant, refuses them from the moment it is revoked, fails closed without the authority, and keeps the evidence across a restart", async () => {
      const { startLocalAuthority } = await import(pathToFileURL(AUTHBOUNDRY_LOCAL!).href);
      const dataDir = join(root, "authority");
      const settings = {
        adminSecret: ADMIN_SECRET,
        application: { capabilities: CAPABILITIES, id: "liveapp", name: "Live app" },
        dataDir,
        executable: AUTHBOUNDRY_CLI_PATH,
        executor: { id: "agent:liveapp", name: "Live app" },
      };
      let authority = await startLocalAuthority(settings);
      const held = {
        agentCredential: authority.agentCredential,
        checkCredential: authority.checkCredential,
      };
      const server = await startPackagedEveStart(app.appRoot, {
        env: withoutVercelEnv({
          AUTHBOUNDRY_AGENT_CREDENTIAL: held.agentCredential,
          AUTHBOUNDRY_APPLICATION: "liveapp",
          AUTHBOUNDRY_CHECK_CREDENTIAL: held.checkCredential,
          AUTHBOUNDRY_URL: authority.url,
        }),
      });
      const events: SessionStreamEvent[] = [];
      const following = new AbortController();
      let follow: Promise<void> = Promise.resolve();
      let delegate: LiveDelegate | undefined;
      try {
        const client = new Client({ auth: { bearer: "alice" }, baseUrl: server.url });
        const { session } = await client.sessions.create();
        const words = (consentId: string, id: string, text: string) => [
          {
            observation: {
              capturedAt: new Date().toISOString(),
              consentId,
              correlationId: id,
              id,
              source: "microphone",
            },
            text,
            type: "text" as const,
          },
        ];
        const refusal = (promise: Promise<unknown>) =>
          promise.then(
            () => undefined,
            (error: unknown) =>
              ClientError.is(error) ? { code: error.code, status: error.status } : String(error),
          );
        const consumed = () =>
          events.flatMap((event) =>
            event.type === "delivery.consumed"
              ? event.data.parts.flatMap((part) =>
                  "observation" in part && part.observation !== undefined ? [part.observation] : [],
                )
              : [],
          );
        follow = (async () => {
          for await (const event of client.sessions
            .attach(session.id, { streamIndex: 0 })
            .stream({ signal: following.signal })) {
            events.push(event);
            if (event.type === "turn.settled") delegate?.settled();
          }
        })().catch(() => {});
        const grantMicrophone = () =>
          authority.grant({
            capabilities: ["capture.microphone"],
            delegator: "user:alice",
            expiresAt: Date.now() + 10 * 60_000,
            purpose: "Let the agent hear Alice during this call",
            resourceId: session.id,
          });

        expect(await refusal(session.send(words("dlg_none", "o_none", "Unheard.")))).toEqual({
          code: "observations_not_authorized",
          status: 403,
        });

        const granted = await grantMicrophone();
        const relayed: string[] = [];
        delegate = new LiveDelegate({
          microphoneConsentId: granted.id,
          relay: async (_id, _kind, text) => {
            relayed.push(text);
          },
          session,
        });
        delegate.delegate("d_1", "Alice says hello.");
        await expect.poll(() => consumed().length, { timeout: 60_000 }).toBe(1);
        expect(consumed()[0]).toMatchObject({ consentId: granted.id, source: "microphone" });

        const bobsGrant = await authority.grant({
          capabilities: ["capture.microphone"],
          delegator: "user:bob",
          expiresAt: Date.now() + 10 * 60_000,
          purpose: "Bob's own call",
          resourceId: session.id,
        });
        expect(
          await refusal(session.send(words(bobsGrant.id, "o_bob", "Bob's grant, Alice's call."))),
        ).toMatchObject({ status: 403 });

        const watching = authority.watch(granted.id, { timeoutMs: 25_000 });
        const revokedAt = Date.now();
        await authority.revoke(granted.id, { reason: "Alice turned the microphone off" });
        const ended = await watching;
        const noticedAfterMs = Date.now() - revokedAt;
        await delegate.dispose();
        expect(ended.status).toBe("revoked");
        expect(noticedAfterMs).toBeLessThan(1_000);
        expect(delegate.delegate("d_2", "Words after the microphone went off.")).toBe(false);
        expect(
          await refusal(session.send(words(granted.id, "o_replayed", "Replayed after revoking."))),
        ).toEqual({ code: "observations_not_authorized", status: 403 });

        const renewed = await grantMicrophone();
        expect(renewed.id).not.toBe(granted.id);
        await session.send(words(renewed.id, "o_renewed", "Alice turned it back on."));
        await expect.poll(() => consumed().length, { timeout: 60_000 }).toBe(2);
        expect(consumed()[1]).toMatchObject({ consentId: renewed.id });

        await authority.close();
        expect(
          await refusal(session.send(words(renewed.id, "o_unreachable", "Nobody can decide."))),
        ).toEqual({ code: "observations_not_authorized", status: 503 });

        authority = await startLocalAuthority({ ...settings, ...held });
        const grants = await authority.delegations("user:alice");
        expect(grants.find((grant: { id: string }) => grant.id === granted.id)).toMatchObject({
          purpose: "Let the agent hear Alice during this call",
          resourceId: session.id,
          status: "revoked",
        });
        const evidence: {
          decision: string;
          reason: string;
          requestedDelegationId: string | null;
          resource: { id: string } | null;
        }[] = await authority.evidence();
        const underFirstGrant = evidence.filter(
          (entry) => entry.requestedDelegationId === granted.id,
        );
        expect(underFirstGrant.map((entry) => entry.decision).toReversed()).toEqual([
          "allow",
          "deny",
        ]);
        expect(underFirstGrant[0]).toMatchObject({ resource: { id: session.id } });
        expect(underFirstGrant[0]?.reason).toMatch(/revoked/);
        expect(JSON.stringify(events)).not.toContain("Replayed after revoking.");
        expect(JSON.stringify(events)).not.toContain("Words after the microphone went off.");
        expect(relayed).not.toContain("Words after the microphone went off.");
        if (process.env.CONSENT_EVIDENCE_FILE)
          await writeFile(
            process.env.CONSENT_EVIDENCE_FILE,
            JSON.stringify(
              { evidence: evidence.toReversed(), grants, noticedAfterMs },
              undefined,
              2,
            ),
          );
      } finally {
        following.abort();
        await follow;
        await server.stop();
        await authority.close();
      }
    }, 240_000);
  },
);
