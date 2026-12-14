"use client";

import { interaction, interactions } from "eve/events";

import {
  createOpenAI,
  type Experimental_OpenAIRealtimeModelLiveOptions as OpenAIRealtimeModelLiveOptions,
} from "@ai-sdk/openai";
import { experimental_useRealtime as useRealtime } from "@ai-sdk/react";
import type { Experimental_RealtimeServerEvent as RealtimeServerEvent } from "ai";
import { LiveDelegate, type LiveObservation } from "eve/experimental/live";
import { type EveMessage, useEveAgent } from "eve/react";
import {
  CameraIcon,
  ImageIcon,
  LoaderCircleIcon,
  MicIcon,
  MicOffIcon,
  PhoneIcon,
  PhoneOffIcon,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { AgentMessage } from "@/app/_components/agent-message";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import { captureCameraFrame, imageObservation, OBSERVATION_TTL_MS } from "@/lib/observations";
import {
  LIVE_INSTRUCTIONS,
  LIVE_MODEL,
  LIVE_WEBSOCKET_URL,
  MAX_CALL_SECONDS,
  VOICE_CLIENT_CONTEXT,
} from "@/lib/voice-config";

// The browser only uses the provider as the Live protocol codec. The single-use
// client secret travels as a WebSocket subprotocol, so no API key ships here.
const model = createOpenAI({
  apiKey: "unused",
  baseURL: "https://ai-gateway.vercel.sh/v1",
}).experimental_realtime(LIVE_MODEL, { api: "live" });

const sessionConfig = {
  instructions: LIVE_INSTRUCTIONS,
  providerOptions: {
    openai: {
      delegation: { type: "client" },
      store: false,
    } satisfies OpenAIRealtimeModelLiveOptions,
  },
};

// GPT-Live-1 rejects context appends over 500 tokens.
const MAX_APPEND_CHARS = 1500;

// Gives trailing transcript words a moment to arrive after a delegation starts.
const TRANSCRIPT_SETTLE_MS = 300;

type Turn = { speaker: "user" | "assistant"; text: string };

export function VoiceCall() {
  const [protocols, setProtocols] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  // The transcript renders as it streams; eve contributes only tool calls and prompts.
  const [turns, setTurns] = useState<readonly Turn[]>([]);
  // Transcript length when each eve request was sent, so its activity renders in place.
  const [anchors, setAnchors] = useState<readonly number[]>([]);
  const turnsRef = useRef<Turn[]>([]);
  const delegatedTurnsRef = useRef(0);
  const delegateRef = useRef<LiveDelegate | null>(null);
  // What the person showed since their last request; it goes with the next one only.
  const observationsRef = useRef<LiveObservation[]>([]);
  const [shown, setShown] = useState(0);
  const pictureInputRef = useRef<HTMLInputElement>(null);

  const agent = useEveAgent({
    onError: (cause) => {
      setError(cause.message);
      delegateRef.current?.fail();
    },
    onEvent: (event) => delegateRef.current?.observe(event),
    onFinish: () => delegateRef.current?.settled(),
  });

  const rt = useRealtime({
    api: { protocols: protocols ?? [], websocket: LIVE_WEBSOCKET_URL },
    model,
    onError: (event) => setError(event.message),
    onEvent: (event) => handleEvent(event),
    sessionConfig,
  });

  const { close, connect, sendEvent } = rt;
  const active = rt.status === "connecting" || rt.status === "connected";

  const endCall = useCallback(async () => {
    const delegate = delegateRef.current;
    delegateRef.current = null;
    observationsRef.current = [];
    setShown(0);
    await Promise.allSettled([delegate?.dispose(), close()]);
    setProtocols(null);
  }, [close]);

  // Each client secret is single use, so a new token rebuilds the hook's session
  // and the call connects once that render commits.
  useEffect(() => {
    if (!protocols) return;
    setStarting(false);
    connect().catch((cause: unknown) => setError(String(cause)));
  }, [protocols, connect]);

  useEffect(() => {
    if (rt.status !== "connected") return;
    const timer = setTimeout(() => void endCall(), MAX_CALL_SECONDS * 1000);
    return () => clearTimeout(timer);
  }, [rt.status, endCall]);

  useEffect(() => () => void delegateRef.current?.dispose(), []);

  async function startCall() {
    setError(null);
    setStarting(true);
    // One call is one eve session.
    agent.newSession();
    setTurns((turnsRef.current = []));
    setAnchors([]);
    delegatedTurnsRef.current = 0;
    // eve decides what reaches the agent and which spoken replies answer its prompts.
    // GPT-Live-1 hears progress on its silent `thinking` channel and speaks answers.
    delegateRef.current = new LiveDelegate({
      clientContext: VOICE_CLIENT_CONTEXT,
      relay: (delegationId, kind, text) =>
        sendEvent({
          content:
            text.length <= MAX_APPEND_CHARS ? text : `${text.slice(0, MAX_APPEND_CHARS - 1)}…`,
          delegationId,
          providerOptions: { openai: { channel: kind === "answer" ? "commentary" : "thinking" } },
          type: "context-append",
        }),
      session: agent,
    });

    const response = await fetch("/api/live/client-secret", { method: "POST" }).catch(() => null);
    const body = ((await response?.json().catch(() => null)) ?? {}) as {
      readonly error?: string;
      readonly token?: string;
    };

    if (!response?.ok || !body.token) {
      setError(body.error ?? "Could not start a voice session.");
      setStarting(false);
      return;
    }

    setProtocols(["ai-gateway-realtime.v1", `ai-gateway-auth.${body.token}`]);
  }

  function handleEvent(event: RealtimeServerEvent) {
    switch (event.type) {
      case "transcript-fragment":
        appendTranscript(event.speaker, event.delta);
        return;
      case "delegation-created":
        setTimeout(() => {
          const request = takeUserRequest();
          const at = turnsRef.current.length;
          if (delegateRef.current?.delegate(event.delegationId, request, takeObservations())) {
            setAnchors((current) => [...current, at]);
          }
        }, TRANSCRIPT_SETTLE_MS);
        return;
      case "session-closed":
        void endCall();
        return;
    }
  }

  function appendTranscript(speaker: Turn["speaker"], delta: string) {
    const current = turnsRef.current;
    const last = current.at(-1);
    turnsRef.current =
      last?.speaker === speaker
        ? [...current.slice(0, -1), { speaker, text: last.text + delta }]
        : [...current, { speaker, text: delta.trimStart() }];
    setTurns(turnsRef.current);
  }

  /** Everything the user said since the previous delegation. */
  function takeUserRequest(): string {
    const current = turnsRef.current;
    const pending = current.slice(delegatedTurnsRef.current).filter((t) => t.speaker === "user");
    delegatedTurnsRef.current = current.length;
    const request = pending.map((turn) => turn.text.trim()).join(" ");
    return request || (current.findLast((turn) => turn.speaker === "user")?.text.trim() ?? "");
  }

  function takeObservations(): LiveObservation[] {
    const fresh = observationsRef.current.filter(
      (observation) => Date.now() - observation.capturedAt <= OBSERVATION_TTL_MS,
    );
    observationsRef.current = [];
    setShown(0);
    return fresh;
  }

  async function show(capture: () => Promise<LiveObservation>) {
    try {
      observationsRef.current = [...observationsRef.current, await capture()];
      setShown(observationsRef.current.length);
    } catch {
      setError("Could not take that picture. Check the camera permission and try again.");
    }
  }

  const muted = rt.session?.isInputMuted ?? false;
  // Same input wiring as the Web Chat registry's agent-chat.
  const canRespond = (requestId: string) => interaction(agent.view, requestId)?.status === "open";
  const questionsFor = (callId: string) =>
    interactions(agent.view).filter(
      (input) => input.request.kind === "question" && input.call?.callId === callId,
    );

  // eve's k-th user message is the k-th request sent. Its text duplicates the
  // transcript, and so does the spoken answer, so only tools and prompts show.
  const activity: EveMessage[][] = [];
  for (const message of agent.messages) {
    if (message.role === "user") activity.push([]);
    else
      activity.at(-1)?.push({
        ...message,
        parts: message.parts.filter((part) => part.type === "tool" || part.type === "interaction"),
      });
  }
  const activityAt = (index: number) =>
    activity
      .flatMap((messages, request) => (anchors[request] === index ? messages : []))
      .filter((message) => message.parts.length > 0)
      .map((message) => (
        <AgentMessage
          canRespond={canRespond}
          view={agent.view}
          key={message.id}
          message={message}
          onAnswers={async (responses) => {
            await agent.respond(responses).catch(() => {});
          }}
          questionsFor={questionsFor}
        />
      ));

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col">
      <Conversation className="min-h-0 flex-1">
        <ConversationContent className="mx-auto w-full max-w-3xl gap-6 px-4 pt-6 pb-10 sm:px-6">
          {turns.map((turn, index) => (
            <Fragment key={index}>
              {activityAt(index)}
              <Message from={turn.speaker}>
                <MessageContent>
                  <MessageResponse>{turn.text}</MessageResponse>
                </MessageContent>
              </Message>
            </Fragment>
          ))}
          {activityAt(turns.length)}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>

      <div className="mx-auto flex w-full max-w-3xl flex-col items-center gap-3 px-4 pt-4 pb-6">
        {error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
        <div className="flex items-center gap-3">
          {active ? (
            <>
              <Button
                aria-label={muted ? "Unmute microphone" : "Mute microphone"}
                onClick={() =>
                  void sendEvent({ type: muted ? "input-audio-unmute" : "input-audio-mute" })
                }
                size="icon-lg"
                variant="outline"
              >
                {muted ? <MicOffIcon /> : <MicIcon />}
              </Button>
              <Button
                aria-label="Show the camera"
                onClick={() => void show(captureCameraFrame)}
                size="icon-lg"
                variant="outline"
              >
                <CameraIcon />
              </Button>
              <Button
                aria-label="Share a picture"
                onClick={() => pictureInputRef.current?.click()}
                size="icon-lg"
                variant="outline"
              >
                <ImageIcon />
              </Button>
              <input
                accept="image/*"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (file) void show(() => imageObservation(file));
                }}
                ref={pictureInputRef}
                type="file"
              />
              <Button onClick={() => void endCall()} size="lg" variant="destructive">
                <PhoneOffIcon />
                End call
              </Button>
            </>
          ) : (
            <Button disabled={starting} onClick={() => void startCall()} size="lg">
              {starting ? <LoaderCircleIcon className="animate-spin" /> : <PhoneIcon />}
              Start call
            </Button>
          )}
        </div>
        <p className="text-sm text-muted-foreground">
          {rt.status === "connected" && shown > 0
            ? `${shown === 1 ? "1 picture goes" : `${shown} pictures go`} with your next question.`
            : rt.status === "connected"
              ? "On call. Talk naturally; you can interrupt at any time."
              : rt.status === "connecting"
                ? "Connecting…"
                : "Calls end automatically after 10 minutes."}
        </p>
      </div>
    </div>
  );
}
