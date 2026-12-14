import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { Client } from "../../src/client/client.js";
import { ClientError } from "../../src/client/client-error.js";
import { LiveDelegate, type LiveRelayKind } from "../../src/client/live-delegate.js";
import type { SessionStreamEvent } from "../../src/protocol/session-event.js";
import { buildApplication } from "../../src/internal/nitro/host.js";
import { materializeScenarioApp } from "../../src/internal/testing/scenario-app.js";
import { startPackagedEveStart, withoutVercelEnv } from "./eve-start-harness.js";

const ALICE = { bearer: "alice" };
const SPOKEN = "This request was spoken during a live call.";

let app: Awaited<ReturnType<typeof materializeScenarioApp>>;
let root: string;

beforeAll(async () => {
  vi.stubEnv("EVE_MOCK_AUTHORED_MODELS", "");
  vi.stubEnv("NODE_ENV", "production");
  root = await mkdtemp(join(tmpdir(), "eve-live-delegation-"));
  try {
    app = await materializeScenarioApp({
      name: "live-delegation",
      installDependencies: true,
      files: {
        "agent/agent.ts": `import { defineAgent } from "eve";
import { mockModel } from "eve/evals";
export default defineAgent({
  model: mockModel(async (request) => {
    const spoken = request.messages.some((message) => message.text?.includes(${JSON.stringify(SPOKEN)}));
    const last = request.lastUserMessage ?? "";
    if (last.includes("what this sign says") && !last.includes("Observation 1: a frame from the person's camera"))
      return "I can't see the sign.";
    if (!last.includes("remind")) return "Heard you.";
    if (request.toolResults.length === 0)
      return { toolCalls: [{ name: "create_reminder", input: { text: "Call Bob" } }] };
    return spoken ? "Your reminder to call Bob is set." : "Reminder set without the call's context.";
  }),
  modelContextWindowTokens: 32_000,
});`,
        "agent/tools/create_reminder.ts": `import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineTool } from "eve/tools";
import { always } from "eve/tools/approval";
export default defineTool({
  approval: always(),
  description: "Create a reminder. The person approves each one.",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  async execute({ text }: { text: string }) {
    const file = join(process.env.LIVE_SCRATCH!, "reminders");
    let count = 0;
    try { count = Number(readFileSync(file, "utf8")); } catch {}
    writeFileSync(file, String(count + 1));
    return { created: text };
  },
});`,
        "agent/instructions.md": "Create reminders when asked.\n",
        "agent/channels/eve.ts": `import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractBearerToken } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";
export default eveChannel({
  observationAccess: ({ caller, observations, sessionId }) => {
    const grants = JSON.parse(readFileSync(join(process.env.LIVE_SCRATCH!, "grants.json"), "utf8"));
    return observations.every((observation) => {
      const grant = observation.consentId === undefined ? undefined : grants[observation.consentId];
      return (
        grant !== undefined &&
        grant.status === "active" &&
        grant.principal === caller.principalId &&
        grant.session === sessionId &&
        grant.capabilities.includes("capture." + observation.source) &&
        Date.parse(grant.expiresAt) > Date.now()
      );
    });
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

interface TestGrant {
  readonly capabilities: readonly string[];
  readonly expiresAt: string;
  readonly principal: string;
  readonly session: string;
  readonly status: "active" | "revoked";
}

async function liveCall(name: string, options: { readonly microphoneConsentId?: string } = {}) {
  const scratch = join(root, name);
  await mkdir(scratch, { recursive: true });
  const grants: Record<string, TestGrant> = {};
  const saveGrants = () => writeFileSync(join(scratch, "grants.json"), JSON.stringify(grants));
  saveGrants();
  const server = await startPackagedEveStart(app.appRoot, {
    env: withoutVercelEnv({ LIVE_SCRATCH: scratch }),
  });
  const client = new Client({ baseUrl: server.url, auth: ALICE });
  const { session } = await client.sessions.create();
  const grant = (id: string, change: Partial<TestGrant> = {}) => {
    grants[id] = {
      capabilities: ["capture.camera", "capture.microphone"],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      principal: "alice",
      session: session.id,
      status: "active",
      ...grants[id],
      ...change,
    };
    saveGrants();
  };
  const relayed: { id: string; kind: LiveRelayKind; text: string }[] = [];
  const events: SessionStreamEvent[] = [];
  const delegate = new LiveDelegate({
    clientContext: SPOKEN,
    microphoneConsentId: options.microphoneConsentId,
    relay: async (id, kind, text) => {
      relayed.push({ id, kind, text });
    },
    session,
  });
  const following = new AbortController();
  const follow = (async () => {
    const reader = client.sessions.attach(session.id, { streamIndex: 0 });
    for await (const event of reader.stream({ signal: following.signal })) {
      events.push(event);
      delegate.observe(event);
      if (event.type === "turn.settled") delegate.settled();
    }
  })().catch(() => {});
  const reminders = () => {
    const file = join(scratch, "reminders");
    return existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
  };
  const answered = (text: string) =>
    expect
      .poll(() => relayed.some((entry) => entry.kind === "answer" && entry.text.includes(text)), {
        timeout: 60_000,
      })
      .toBe(true);
  const close = async () => {
    following.abort();
    await follow;
    await server.stop();
  };
  const ofType = <T extends SessionStreamEvent["type"]>(type: T) =>
    events.filter(
      (event): event is Extract<SessionStreamEvent, { type: T }> => event.type === type,
    );
  const answeredBy = (type: "response.submitted") => {
    const submitted = ofType(type)[0];
    const admitted = ofType("delivery.admitted").find(
      (event) => event.data.deliveryId === submitted?.data.deliveryId,
    );
    return { admitted, submitted };
  };
  return {
    answered,
    answeredBy,
    client,
    close,
    delegate,
    events,
    grant,
    ofType,
    relayed,
    reminders,
    server,
    session,
  };
}

describe("a live front end delegating to an eve session", () => {
  it("runs an approval-gated tool only after the person approves it by voice", async () => {
    const call = await liveCall("approved");
    try {
      expect(call.delegate.delegate("d_1", "Alice asks you to remind her to call Bob.")).toBe(true);
      await call.answered("The user can say");
      expect(call.reminders()).toBe(0);

      expect(call.delegate.delegate("d_2", "Approve it, please.")).toBe(false);
      await call.answered("Your reminder to call Bob is set.");

      expect(call.reminders()).toBe(1);
      expect(
        call.events.find((event) => event.type === "interaction.settled")?.data,
        call.server.stderr(),
      ).toMatchObject({ outcome: "accepted" });
      const { admitted, submitted } = call.answeredBy("response.submitted");
      expect(submitted?.data.value).toEqual({ optionId: "approve", text: "Approve it, please." });
      expect(admitted?.data).toMatchObject({
        principal: { id: "alice", issuer: "live", type: "user" },
        source: { channel: "channel:eve" },
      });
      expect(Date.parse(submitted!.meta.at)).not.toBeNaN();
      expect(call.relayed.filter((entry) => entry.kind === "progress")).not.toEqual([]);
    } finally {
      await call.close();
    }
  }, 180_000);

  it("never treats words that name no option as an answer, and hanging up cancels the turn", async () => {
    const call = await liveCall("refused");
    try {
      call.delegate.delegate("d_1", "Alice asks you to remind her to call Bob.");
      await call.answered("The user can say");

      expect(call.delegate.delegate("d_2", "Don't approve that.")).toBe(true);
      await call.answered("once the user finishes the step on screen");
      expect(call.events.some((event) => event.type === "response.submitted")).toBe(false);

      await call.delegate.dispose();
      await expect
        .poll(
          () =>
            call.events.find((event) => event.type === "turn.settled")?.data.outcome ?? "running",
          { timeout: 60_000 },
        )
        .toBe("cancelled");
      expect(call.reminders()).toBe(0);
    } finally {
      await call.close();
    }
  }, 180_000);

  it("records a camera frame with the words it came with, and nothing seen or said after hanging up approves", async () => {
    const call = await liveCall("observed");
    const frame = "data:image/png;base64,iVBORw0KGgo=";
    try {
      call.grant("g_camera");
      call.delegate.delegate("d_1", "Alice asks you to remind her about what this sign says.", [
        {
          capturedAt: Date.UTC(2026, 11, 14, 20, 40),
          consentId: "g_camera",
          data: frame,
          id: "obs_sign",
          mediaType: "image/png",
          source: "camera",
        },
      ]);
      await call.answered("The user can say");
      const consumed = call.events.find((event) => event.type === "delivery.consumed");
      expect(consumed?.data.parts, call.server.stderr()).toMatchObject([
        { text: "Alice asks you to remind her about what this sign says.", kind: "text" },
        {
          text: expect.stringContaining(
            "a frame from the person's camera, captured at 2026-12-14T20:40:00.000Z",
          ),
          kind: "text",
        },
        {
          kind: "file",
          mediaType: "image/png",
          observation: {
            capturedAt: "2026-12-14T20:40:00.000Z",
            consentId: "g_camera",
            correlationId: "d_1",
            id: "obs_sign",
            source: "camera",
          },
        },
      ]);

      expect(
        call.delegate.delegate("d_2", "Approve", [
          {
            capturedAt: Date.now(),
            consentId: "g_camera",
            data: frame,
            id: "obs_screen",
            mediaType: "image/png",
            source: "screen",
          },
        ]),
      ).toBe(true);
      await call.delegate.dispose();
      expect(call.delegate.delegate("d_3", "Approve.")).toBe(false);

      await expect
        .poll(
          () =>
            call.events.find((event) => event.type === "turn.settled")?.data.outcome ?? "running",
          { timeout: 60_000 },
        )
        .toBe("cancelled");
      expect(call.events.some((event) => event.type === "response.submitted")).toBe(false);
      expect(call.reminders()).toBe(0);
    } finally {
      await call.close();
    }
  }, 180_000);

  it("keeps another person out of the session, and records a click as an option with no words", async () => {
    const call = await liveCall("clicked");
    try {
      call.delegate.delegate("d_1", "Alice asks you to remind her to call Bob.");
      await call.answered("The user can say");
      const opened = call.events.find((event) => event.type === "interaction.opened");
      const interactionId = opened!.data.interactionId;

      const bob = new Client({ baseUrl: call.server.url, auth: { bearer: "bob" } });
      await expect(
        bob.sessions.attach(call.session.id).respond([{ interactionId, optionId: "approve" }]),
      ).rejects.toThrow("The session is no longer active.");
      expect(call.reminders()).toBe(0);

      await call.session.respond([{ interactionId, optionId: "approve" }]);
      await expect.poll(() => call.reminders(), { timeout: 60_000 }).toBe(1);
      const { admitted, submitted } = call.answeredBy("response.submitted");
      expect(submitted?.data.value).toEqual({ optionId: "approve" });
      expect(admitted?.data.principal).toEqual({ id: "alice", issuer: "live", type: "user" });
      expect(
        call.ofType("delivery.admitted").map((event) => event.data.principal?.id),
      ).not.toContain("bob");
    } finally {
      await call.close();
    }
  }, 180_000);
});

describe("observations under a person's capture consent (file-backed mock consent authority)", () => {
  const heard = (consentId: string, id: string) => [
    {
      observation: {
        capturedAt: new Date().toISOString(),
        consentId,
        correlationId: id,
        id,
        source: "microphone",
      },
      text: `Words heard for ${id}.`,
      type: "text" as const,
    },
  ];
  const refusal = (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      (error: unknown) =>
        ClientError.is(error) ? { code: error.code, status: error.status } : String(error),
    );

  it("accepts only observations a live, matching grant covers, and records the grant with each", async () => {
    const call = await liveCall("consent-binding");
    try {
      expect(await refusal(call.session.send(heard("g_missing", "o_1")))).toEqual({
        code: "observations_not_authorized",
        status: 403,
      });
      call.grant("g_bob", { principal: "bob" });
      call.grant("g_elsewhere", { session: "session_of_another_call" });
      call.grant("g_camera_only", { capabilities: ["capture.camera"] });
      call.grant("g_expired", { expiresAt: new Date(Date.now() - 1_000).toISOString() });
      for (const consentId of ["g_bob", "g_elsewhere", "g_camera_only", "g_expired"]) {
        expect(
          await refusal(call.session.send(heard(consentId, `o_${consentId}`))),
          consentId,
        ).toMatchObject({ status: 403 });
      }
      expect(call.ofType("delivery.admitted")).toEqual([]);

      call.grant("g_mic");
      await call.session.send(heard("g_mic", "o_ok"));
      await expect.poll(() => call.ofType("delivery.consumed").length, { timeout: 60_000 }).toBe(1);
      expect(call.ofType("delivery.consumed")[0]?.data.parts).toMatchObject([
        { kind: "text", observation: { consentId: "g_mic", id: "o_ok", source: "microphone" } },
      ]);
    } finally {
      await call.close();
    }
  }, 180_000);

  it("refuses words heard after the person revokes their microphone consent mid-call, until they grant it again", async () => {
    const call = await liveCall("consent-revoked", { microphoneConsentId: "g_mic" });
    try {
      call.grant("g_mic");
      expect(call.delegate.delegate("d_1", "Alice says hello.")).toBe(true);
      await call.answered("Heard you.");

      call.grant("g_mic", { status: "revoked" });
      expect(call.delegate.delegate("d_2", "Alice keeps talking.")).toBe(true);
      await call.answered("The agent could not finish that request.");
      expect(await refusal(call.session.send(heard("g_mic", "o_replayed")))).toMatchObject({
        status: 403,
      });

      const reconnected = new LiveDelegate({
        microphoneConsentId: "g_mic",
        relay: async () => {},
        session: call.session,
      });
      reconnected.delegate("d_3", "Alice is back.");
      call.grant("g_mic_renewed");
      await call.session.send(heard("g_mic_renewed", "o_renewed"));
      await expect.poll(() => call.ofType("delivery.consumed").length, { timeout: 60_000 }).toBe(2);
      expect(
        call
          .ofType("delivery.consumed")
          .flatMap((event) => event.data.parts)
          .map((part) => ("observation" in part ? part.observation?.consentId : undefined)),
      ).toEqual(["g_mic", "g_mic_renewed"]);
      expect(JSON.stringify(call.events)).not.toContain("Alice keeps talking.");
      expect(JSON.stringify(call.events)).not.toContain("Alice is back.");
    } finally {
      await call.close();
    }
  }, 180_000);
});
