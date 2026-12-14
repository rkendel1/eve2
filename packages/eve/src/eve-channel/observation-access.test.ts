import { describe, expect, it, vi } from "vitest";

import type { SessionAuthContext } from "#channel/types.js";
import {
  observationAccessDenial,
  observationsOnCreateResponse,
} from "#eve-channel/observation-access.js";
import type { MessageContent } from "#shared/message-content.js";

const alice: SessionAuthContext = {
  attributes: {},
  authenticator: "live",
  issuer: "live",
  principalId: "alice",
  principalType: "user",
};

const frame = {
  capturedAt: "2026-12-14T20:40:00.000Z",
  consentId: "g-camera",
  id: "obs_1",
  source: "camera",
};
const words = {
  capturedAt: "2026-12-14T20:40:01.000Z",
  consentId: "g-mic",
  id: "d_1:words",
  source: "microphone",
};
const observed: MessageContent = [
  { observation: words, text: "What does this sign say?", type: "text" },
  {
    data: "data:image/jpeg;base64,/9j/",
    mediaType: "image/jpeg",
    observation: frame,
    type: "file",
  },
];

const deny = (
  message: MessageContent,
  policy?: Parameters<typeof observationAccessDenial>[0]["policy"],
) => observationAccessDenial({ caller: alice, message, policy, sessionId: "s1" });

describe("observation access", () => {
  it("asks nothing about a message without observations", async () => {
    const policy = vi.fn(() => false);
    expect(await deny("Hello", policy)).toBeUndefined();
    expect(await deny([{ text: "Hello", type: "text" }], policy)).toBeUndefined();
    expect(policy).not.toHaveBeenCalled();
  });

  it("refuses observations when the channel has no policy", async () => {
    const response = await deny(observed);
    expect(response?.status).toBe(403);
    await expect(response!.json()).resolves.toMatchObject({
      code: "observations_not_authorized",
      error: expect.stringContaining("observationAccess"),
    });
  });

  it("gives the policy the caller, the session and every observation with its consent", async () => {
    const policy = vi.fn(() => true);
    expect(await deny(observed, policy)).toBeUndefined();
    expect(policy).toHaveBeenCalledWith({
      caller: alice,
      observations: [words, frame],
      sessionId: "s1",
    });
  });

  it("refuses the message when the policy says no, or anything but true", async () => {
    for (const answer of [false, undefined, "yes", 1]) {
      const response = await deny(observed, () => answer as boolean);
      expect(response?.status).toBe(403);
    }
  });

  it("refuses the message when the policy fails", async () => {
    const response = await deny(observed, async () => {
      throw new Error("authority unreachable");
    });
    expect(response?.status).toBe(503);
    await expect(response!.json()).resolves.toMatchObject({ code: "observations_not_authorized" });
  });

  it("never lets a message that creates a session carry observations", async () => {
    expect(observationsOnCreateResponse("Hello")).toBeUndefined();
    expect(observationsOnCreateResponse(observed)?.status).toBe(400);
  });
});
