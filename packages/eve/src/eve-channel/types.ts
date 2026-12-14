import type { ChannelCors } from "#channel/cors.js";
import type { MessageContent, MessageObservation } from "#shared/message-content.js";

import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";
import type { TrustedForwarders } from "#channel/forwarded-principal.js";
import type { AuthFn, AuthResult } from "#public/channels/auth.js";
import type { UploadPolicyInput } from "#public/channels/upload-policy.js";
import type { FetchFileFunction } from "#shared/channel-definition.js";
import type { JsonObject } from "#shared/json.js";
import type {
  AudienceContext,
  Channel,
  ChannelContinuationOps,
  ChannelEvents,
} from "#public/definitions/channel.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";

export type { ForwardedAssertion, TrustedForwarders } from "#channel/forwarded-principal.js";

/** Verified caller identity and request-local permissions for the eve HTTP channel. */
export interface EveAuthResult extends AuthResult {
  /**
   * Allows creating sessions with tool replacements and reading stub verification results.
   * Omitted or false denies both operations. Never persisted or forwarded as session identity.
   */
  readonly allowToolStubs?: boolean;
  /**
   * Decides whether this request may read `GET /eve/v1/info`. `true` allows it, `false` denies
   * it even for operator principals, and omitted serves only operators (`service`, `runtime`,
   * and callers a configured `localDev()` admits). Never persisted or forwarded.
   */
  readonly allowAgentInfo?: boolean;
}

/** An eve-channel authenticator; ordinary identity-only authenticators also satisfy this type. */
export type EveAuthFn = AuthFn<Request, EveAuthResult>;

/**
 * Event-handler channel context exposed by `eveChannel({ events })`. The default eve HTTP channel
 * has no platform-specific state, so handlers receive optional continuation routing here and the
 * `SessionContext` third argument from {@link ChannelEvents}.
 */
export type EveEventContext = ChannelContinuationOps;

/** Runtime stream-event handlers supported by `eveChannel({ events })`. */
export type EveChannelEvents = ChannelEvents<EveEventContext>;

/**
 * Turn-scoped context: a string, an array of strings, or a JSON object. The same
 * shape the eve client sends as `clientContext`.
 */
export type ClientContextValue = string | readonly string[] | JsonObject;

/** Low-level eve HTTP handle exposed to `eveChannel({ onMessage })`. */
export interface EveHandle {
  /** Route-auth result for the request; `onMessage` chooses session auth by returning `{ auth }`. */
  readonly caller: SessionAuthContext | null;
  /** The request's `clientContext`, exactly as the client sent it. `undefined` when it sent none. */
  readonly clientContext?: ClientContextValue;
  /** Replay-stable identity of a trusted remote-subagent create operation. */
  readonly invocation?: { readonly operationId: string };
  readonly request: Request;
  /** Existing runtime session id for follow-up requests. */
  readonly sessionId?: string;
}

/** Pre-dispatch context passed to `eveChannel({ onMessage })`. */
export interface EveMessageContext {
  readonly eve: EveHandle;
}

/**
 * Result of `eveChannel({ onMessage })`. The object dispatches the inbound message,
 * optionally prepending `context` strings as user messages.
 */
export type EveMessageResult = {
  readonly auth: SessionAuthContext | null;
  /** Context strings prepended as user messages and kept in session history. */
  readonly context?: readonly string[];
  /**
   * Context for this turn only, replacing the request's `clientContext`. Like
   * request `clientContext`, it reaches every model call in the turn and is not
   * kept in session history. It takes the same shape as request `clientContext`
   * and becomes model messages the same way, without the `Client context:` label
   * eve adds to client-supplied entries. Return `[]` to drop the request's
   * context; omit it to keep the request's context.
   */
  readonly clientContext?: ClientContextValue;
  /**
   * Prior conversation added as user and assistant turns before this message.
   * Resolve it on the server and authorize the caller against the stored
   * conversation.
   */
  readonly history?: readonly SessionHistoryMessage[];
  /** Sets the title when creating a workflow or sending its first message after prewarming. */
  readonly title?: string;
};

/** Synchronous or asynchronous `onMessage` result. */
export type EveMessageResultOrPromise = EveMessageResult | Promise<EveMessageResult>;

/**
 * Default `onMessage` auth projection: returns {@link EveHandle.caller} unchanged as the
 * runtime session auth when {@link EveChannelConfig.onMessage} is omitted. Call it from a custom `onMessage` to inherit the default while adding `context`.
 */
export function defaultEveAuth(ctx: EveMessageContext): SessionAuthContext | null {
  return ctx.eve.caller;
}

/**
 * What a request does to a session: `read` its stream or tool stubs, send a `message`,
 * `respond` to its requests, `control` it (cancel, compact, clear, resume, end, reset), or
 * `prepare` it to answer.
 */
export type SessionOperation = "read" | "message" | "respond" | "control" | "prepare";

/** The request {@link EveChannelConfig.sessionAccess} decides. */
export interface SessionAccessRequest {
  /** The authenticated caller of this request. */
  readonly caller: SessionAuthContext;
  /** What the request does to the session. */
  readonly operation: SessionOperation;
  /** Whether the caller is the one that created the session. */
  readonly owner: boolean;
  /** The session the request names. */
  readonly sessionId: string;
}

/** Decides whether a caller may perform an operation on a session; return `true` to allow it. */
export type SessionAccessPolicy = (request: SessionAccessRequest) => boolean | Promise<boolean>;

/** The request {@link EveChannelConfig.observationAccess} decides: a message carrying observations. */
export interface ObservationAccessRequest {
  /** The authenticated caller of this request: the person whose consent must cover every observation. */
  readonly caller: SessionAuthContext;
  /** The session the observations would join. */
  readonly sessionId: string;
  /** Every observation in the message, each with the consent it claims to be captured under. */
  readonly observations: readonly MessageObservation[];
}

/**
 * Decides whether a message's observations may join the session; return `true` to accept them all.
 * Ask the authority that owns the person's consent, such as AuthBoundry, on every call: eve keeps no
 * consent state, so a revoked grant is refused from the next message on.
 */
export type ObservationAccessPolicy = (
  request: ObservationAccessRequest,
) => boolean | Promise<boolean>;

/**
 * Configuration for {@link eveChannel}. Only {@link auth} is required;
 * `uploadPolicy`, `onMessage`, and `events` refine the default HTTP behavior.
 */
export interface EveChannelConfig {
  /**
   * Route auth policy: a single {@link EveAuthFn} or an ordered array walked by {@link routeAuth}.
   * The first entry returning an {@link EveAuthResult} wins; `null` / `undefined` skips to
   * the next; exhaustion (including the empty array) rejects with 401. Include `none()` last for anonymous traffic.
   * Ordinary authenticators grant no tool-replacement permission; return `allowToolStubs: true`
   * from an eve-channel callback to grant it for that request. Return `allowAgentInfo` to
   * override who reads `GET /eve/v1/info`.
   */
  readonly auth: EveAuthFn | readonly EveAuthFn[];
  /**
   * Conversation audience classification, fixed when the session is created.
   *
   * By default, `user`, `service`, and `runtime` principals are `private`.
   * Anonymous callers and every other principal type are `unknown`, which
   * trace consumers treat as non-public.
   *
   * Pass a constant audience, or a function receiving the authenticated
   * principal, channel, and deployment environment. Continuation
   * turns from a different caller do not reclassify an existing session.
   */
  readonly audience?:
    | ChannelAudience
    | ((input: Omit<AudienceContext<undefined>, "state">) => ChannelAudience);
  /**
   * The trusted-forwarders policy: which transport-authenticated callers may
   * assert a forwarded principal, callback-marked public trace audience, or
   * remote parent lineage. The predicate receives the *verified* route-auth
   * principal of the forwarder and must match it precisely (for example
   * `(forwarder) => forwarder.subject === vercelSubject({ teamSlug, projectName })`).
   * A permissive predicate lets any authenticated forwarder assert any principal,
   * public trace audience, or remote lineage.
   *
   * The second argument carries what the forwarder asserts. `assertion.principal`
   * holds the stamped `current` and `initiator` contexts the forwarder asserts,
   * so a receiver can limit a forwarder to the identities it may speak for, such as
   * one authenticator and issuer. `initiator` takes effect only on session
   * creation; on continuation it is the asserted value, not the session's pinned
   * initiator. `assertion.principal` is absent when the predicate decides remote
   * parent lineage for a request that forwards no principal.
   *
   * When a trusted forwarder's assertion is accepted on session creation, the
   * forwarded principal replaces `session.auth.current` and
   * `session.auth.initiator`. On continuation, only `session.auth.current`
   * changes; the initiator remains pinned to the session's creator. The
   * forwarder is recorded on accepted contexts as the `eve:forwarded-by`
   * attribute. An accepted public audience is evaluated by this deployment's
   * trace policies; the default records model and tool content. Omit the option
   * to reject forwarded principals with 403 and ignore forwarded audience and
   * remote lineage.
   */
  readonly trustedForwarders?: TrustedForwarders;
  /**
   * Who may act on an existing session. By default only the caller that created the session may
   * read it, message it, answer its requests, or control it; knowing a session ID grants nothing.
   * The policy replaces that default for every session route and runs on every request, so it can
   * consult your own records and a revoked grant takes effect on the next request. It is not
   * asked about a session that doesn't exist, which every caller sees as unknown.
   */
  readonly sessionAccess?: SessionAccessPolicy;
  /**
   * Who may add observations (message parts that carry an `observation`: words a front end heard,
   * camera frames, screen captures, chosen files) to a session. Without a policy every such message is
   * refused with 403 `observations_not_authorized`. A policy that throws refuses it with 503. A
   * message that creates a session carries no observations: send them once the session exists.
   */
  readonly observationAccess?: ObservationAccessPolicy;
  /**
   * Attachment policy for inbound file parts. Omit for the framework default (25 MB cap, all media
   * types); `"disabled"` rejects every attachment; a partial config is merged onto the default. Violations in the
   * request reject with 413 (too large) or 415 (bad type). eve also checks every file it stages, including URLs, on
   * its final bytes and verified media type; a file that breaks the policy there reaches the model as a note.
   */
  readonly uploadPolicy?: UploadPolicyInput;
  /**
   * Loads a file part whose `data` is a URL, such as a browser upload that went
   * to your own storage first. The bytes then skip the request body limit and
   * the workflow start payload, and load inside the workflow step.
   *
   * Return bytes or `{ bytes, mediaType?, filename? }` to stage the file, or
   * `null` when the URL is not yours: eve then downloads a public `https:` URL
   * itself. Fetched bytes must pass {@link uploadPolicy}.
   */
  readonly fetchFile?: FetchFileFunction;
  /**
   * Browser CORS policy for the eve HTTP routes. Omit or pass `false` to leave
   * CORS untouched, pass `true` for fully permissive CORS, or pass an options
   * object to narrow the policy.
   */
  readonly cors?: ChannelCors;
  /** Policy for follow-up messages that arrive while a turn is active. */
  readonly turnPolicy?: TurnPolicy;
  /**
   * Pre-dispatch hook for inbound eve HTTP messages. Runs after route auth and body
   * parsing, before runtime dispatch. Message-free creation skips this hook and
   * parks before session initialization. The first message supplies auth and context
   * for initialization and its first turn.
   */
  readonly onMessage?: (
    ctx: EveMessageContext,
    message: MessageContent,
  ) => EveMessageResultOrPromise;
  /**
   * Runtime stream-event handlers for the default eve HTTP channel. Handlers receive
   * the event data, {@link EveEventContext}, and `SessionContext` (the same shape as custom channels).
   */
  readonly events?: EveChannelEvents;
}

/**
 * Concrete return type of {@link eveChannel}. Named so consumers can default-export an
 * `eveChannel(...)` call under `declaration: true` without TypeScript falling back to an
 * internal path for `Channel`.
 */
export interface EveChannel extends Channel {}
