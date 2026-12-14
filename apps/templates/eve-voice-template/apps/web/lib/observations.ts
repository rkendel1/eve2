import type { LiveObservation } from "eve/experimental/live";

/** Longest edge of an observation sent to the agent, so each frame stays small. */
const MAX_EDGE = 1024;

/** Observations captured more than this long before the person's request are dropped. */
export const OBSERVATION_TTL_MS = 2 * 60 * 1000;

function encode(source: CanvasImageSource, width: number, height: number) {
  const scale = Math.min(1, MAX_EDGE / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  canvas.getContext("2d")?.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.85);
}

/**
 * Takes one frame from the camera and stops it at once: the camera is on only while the person
 * asks for a picture, never in the background.
 */
export async function captureCameraFrame(): Promise<LiveObservation> {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: "environment" },
  });
  try {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    await video.play();
    const capturedAt = Date.now();
    const data = encode(video, video.videoWidth, video.videoHeight);
    return { capturedAt, data, id: crypto.randomUUID(), mediaType: "image/jpeg", source: "camera" };
  } finally {
    for (const track of stream.getTracks()) track.stop();
  }
}

/** Turns an image the person chose into an observation. */
export async function imageObservation(file: File): Promise<LiveObservation> {
  const bitmap = await createImageBitmap(file);
  try {
    const data = encode(bitmap, bitmap.width, bitmap.height);
    return {
      capturedAt: Date.now(),
      data,
      id: crypto.randomUUID(),
      mediaType: "image/jpeg",
      source: "file",
    };
  } finally {
    bitmap.close();
  }
}
