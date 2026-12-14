import type { SessionAuthContext } from "#channel/types.js";
import { createLogger } from "#internal/logging.js";
import type { MessageContent, MessageObservation } from "#shared/message-content.js";
import type { ObservationAccessPolicy } from "./types.js";

const log = createLogger("eve-channel.observations");

export function observationsOf(message: MessageContent | undefined): MessageObservation[] {
  if (message === undefined || typeof message === "string") return [];
  return message.flatMap((part) => (part.observation === undefined ? [] : [part.observation]));
}

export function observationsOnCreateResponse(
  message: MessageContent | undefined,
): Response | undefined {
  if (observationsOf(message).length === 0) return undefined;
  return Response.json(
    {
      code: "observations_need_session",
      error:
        "A message that creates a session cannot carry observations. Create the session, then send them.",
      ok: false,
    },
    { status: 400 },
  );
}

export async function observationAccessDenial(input: {
  readonly caller: SessionAuthContext;
  readonly sessionId: string;
  readonly message: MessageContent | undefined;
  readonly policy: ObservationAccessPolicy | undefined;
}): Promise<Response | undefined> {
  const observations = observationsOf(input.message);
  if (observations.length === 0) return undefined;
  if (input.policy === undefined) {
    return refused(
      403,
      "This channel accepts no observations. Configure eveChannel({ observationAccess }) to check the person's consent, for example an AuthBoundry capture grant.",
    );
  }
  let allowed: boolean;
  try {
    allowed =
      (await input.policy({
        caller: input.caller,
        observations,
        sessionId: input.sessionId,
      })) === true;
  } catch (error) {
    log.warn("observation access policy failed; refusing the observations", {
      error: error instanceof Error ? error.message : String(error),
    });
    return refused(
      503,
      "Consent could not be checked, so the observations were refused. Try again.",
    );
  }
  return allowed
    ? undefined
    : refused(403, "The person's consent does not cover these observations.");
}

function refused(status: 403 | 503, error: string): Response {
  return Response.json(
    { code: "observations_not_authorized", error, ok: false },
    { headers: { "cache-control": "no-store" }, status },
  );
}
