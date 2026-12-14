// Injected before the page loads. Replaces the microphone with a WebAudio stream the harness
// controls: silence until window.__speak(base64Wav) plays one utterance. Camera requests go to
// the browser's own (fake, under the harness) camera. Returns timestamps
// (performance.timeOrigin-based ms) for when the speech started and ended.
(() => {
  let context;
  let destination;
  const ready = () => {
    context ??= new AudioContext({ sampleRate: 24_000 });
    destination ??= context.createMediaStreamDestination();
    return { context, destination };
  };
  const realGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    if (!constraints || !constraints.audio) return realGetUserMedia(constraints);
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
