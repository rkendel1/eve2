// Injected before the page loads. Replaces the microphone with a WebAudio stream the harness
// controls: silence until window.__speak(base64Wav) plays one utterance. Returns timestamps
// (performance.timeOrigin-based ms) for when the speech started and ended.
(() => {
  let context;
  let destination;
  const ready = () => {
    context ??= new AudioContext({ sampleRate: 24_000 });
    destination ??= context.createMediaStreamDestination();
    return { context, destination };
  };
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    if (!constraints || !constraints.audio)
      throw new DOMException("No camera here", "NotFoundError");
    const { context: audio, destination: out } = ready();
    if (audio.state === "suspended") await audio.resume();
    return out.stream;
  };
  window.__speak = async (base64Wav) => {
    const { context: audio, destination: out } = ready();
    if (audio.state === "suspended") await audio.resume();
    const bytes = Uint8Array.from(atob(base64Wav), (c) => c.charCodeAt(0));
    const buffer = await audio.decodeAudioData(bytes.buffer);
    const source = audio.createBufferSource();
    source.buffer = buffer;
    source.connect(out);
    const startedAt = performance.timeOrigin + performance.now();
    await new Promise((resolve) => {
      source.onended = resolve;
      source.start();
    });
    return { startedAt, endedAt: performance.timeOrigin + performance.now() };
  };
})();
