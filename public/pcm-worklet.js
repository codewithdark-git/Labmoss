// Hands the microphone's sound to the page in quarter seconds of 16-bit samples (lib/recorder.ts).
// A file of its own: the app's rules for scripts allow no code made at run time.
class Pcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Int16Array(4000);
    this.n = 0;
    this.port.onmessage = () => { this.send(); this.port.postMessage(null); };
  }
  send() {
    if (this.n) this.port.postMessage(this.buf.slice(0, this.n));
    this.n = 0;
  }
  process(inputs) {
    const sound = inputs[0][0];
    if (sound) {
      for (const v of sound) {
        this.buf[this.n++] = Math.max(-1, Math.min(1, v)) * 32767;
        if (this.n === this.buf.length) this.send();
      }
    }
    return true;
  }
}
registerProcessor("pcm", Pcm);
