// One recording from the microphone, kept in memory only. For a speech service MediaRecorder writes Opus: five
// minutes are about 1.2 MB, where plain WAV would be 10 MB to send over a slow line. To be written down on this PC
// the plain samples come out piece by piece while the person speaks.
import { SILENT_PEAK, barLevel } from "./dictation";

export interface Recording {
  /** Loudness now, 0 to 1. */
  level: () => number;
  /** Ends it. `silent`: nothing louder than a quiet room came in. `audio` is empty when the samples went to `onPcm`. */
  stop: () => Promise<{ audio: Blob; silent: boolean }>;
  /** Ends it and drops the sound. */
  cancel: () => void;
}

/**
 * Opens the microphone. Rejects with the browser's DOMException. `onLost`: the microphone was unplugged.
 * `onPcm`: gets the sound as 16 kHz samples, a quarter second at a time.
 */
export async function record(onLost: () => void, onPcm?: (pcm: Int16Array) => void): Promise<Recording> {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") throw new DOMException("No microphone access", "NotSupportedError");
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  let context: AudioContext | null = null;
  let timer = 0;
  const release = () => {
    window.clearInterval(timer);
    for (const t of stream.getTracks()) { t.onended = null; t.stop(); }
    void context?.close().catch(() => { /* closed already */ });
    context = null;
  };
  try {
    // The analyser only listens: it is not connected to the speakers. The context changes the rate by itself.
    context = new AudioContext(onPcm ? { sampleRate: 16_000 } : undefined);
    const source = context.createMediaStreamSource(stream);
    const sound = onPcm ? await samplesOut(context, source, onPcm) : opusOut(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    let level = 0;
    let peak = 0;
    // Only a meter that ran the whole time may say that nothing was heard (it takes a moment to start).
    let sure = true;
    let ticks = 0;
    void context.resume().catch(() => { sure = false; });
    timer = window.setInterval(() => {
      ticks++;
      if (document.hidden || (ticks > 12 && context?.state !== "running")) sure = false;
      analyser.getFloatTimeDomainData(samples);
      level = barLevel(samples);
      for (const v of samples) peak = Math.max(peak, Math.abs(v));
    }, 40);

    stream.getAudioTracks()[0].onended = onLost;
    return {
      level: () => level,
      stop: async () => {
        const audio = await sound.stop();
        release();
        return { audio, silent: sure && peak < SILENT_PEAK };
      },
      cancel: () => { sound.cancel(); release(); },
    };
  } catch (e) {
    release();
    throw e;
  }
}

interface Out { stop: () => Promise<Blob>; cancel: () => void }

function opusOut(stream: MediaStream): Out {
  const mime = ["audio/webm;codecs=opus", "audio/mp4"].find((m) => MediaRecorder.isTypeSupported(m));
  const recorder = new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 32_000 });
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  recorder.start(1000);
  return {
    stop: () => new Promise((resolve) => {
      const done = () => resolve(new Blob(chunks, { type: recorder.mimeType || mime || "audio/webm" }));
      if (recorder.state === "inactive") { done(); return; }
      recorder.onstop = done;
      recorder.stop();
    }),
    cancel: () => {
      recorder.ondataavailable = null;
      if (recorder.state !== "inactive") recorder.stop();
      chunks.length = 0;
    },
  };
}

async function samplesOut(context: AudioContext, source: AudioNode, onPcm: (pcm: Int16Array) => void): Promise<Out> {
  await context.audioWorklet.addModule("/pcm-worklet.js");
  const node = new AudioWorkletNode(context, "pcm");
  let last: (() => void) | null = null;
  node.port.onmessage = (e: MessageEvent<Int16Array | null>) => { if (e.data) onPcm(e.data); else last?.(); };
  source.connect(node);
  // It gives out silence; only a node on the way to the speakers is sure to run.
  node.connect(context.destination);
  return {
    // The samples of the last quarter second are still in there.
    stop: () => new Promise((resolve) => {
      const done = () => { window.clearTimeout(late); node.port.onmessage = null; resolve(new Blob()); };
      const late = window.setTimeout(done, 400);
      last = done;
      node.port.postMessage("end");
    }),
    cancel: () => { node.port.onmessage = null; },
  };
}

export function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:.*?;base64,/, ""));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
