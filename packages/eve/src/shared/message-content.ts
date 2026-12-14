import type { MessageObservation } from "#protocol/session-events/envelope.js";

export type { MessageObservation };

export const MAX_MESSAGE_PARTS = 64;

/** Text a person sends. */
export interface MessageTextPart {
  readonly type: "text";
  readonly text: string;
  /** Set when a front end heard the words (source `microphone`) rather than the person typing them. */
  readonly observation?: MessageObservation;
}

/**
 * A file a person sends. `data` is the file inline, as bytes, base64, or a `data:` URL; or a URL:
 * eve loads URLs through the channel's `fetchFile` or its public HTTPS fallback.
 */
export interface MessageFilePart<
  TData extends Uint8Array | ArrayBuffer | string | URL = Uint8Array | ArrayBuffer | string | URL,
> {
  readonly type: "file";
  readonly mediaType: string;
  readonly filename?: string;
  readonly data: TData;
  /** Set when a front end observed the file rather than the person sending it as a message. */
  readonly observation?: MessageObservation;
}

/** One part of a message a person sends: a {@link MessageTextPart} or a {@link MessageFilePart}. */
export type MessagePart<TData extends MessageFilePart["data"] = MessageFilePart["data"]> =
  | MessageTextPart
  | MessageFilePart<TData>;

/** What a person sends: text, or text and files. */
export type MessageContent<TData extends MessageFilePart["data"] = MessageFilePart["data"]> =
  | string
  | readonly MessagePart<TData>[];
