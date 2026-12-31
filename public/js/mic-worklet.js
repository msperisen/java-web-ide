// The microphone's sound at the device's own rate → 16 kHz mono, in pieces of 40 ms (voice.js).
// Resampled here: an AudioContext of 16 kHz gives silence with some microphones.
class Mic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / 16000;
    this.at = 0; // where the next sample is taken, from this block's start
    this.last = 0; // the block before: its last sample, smoothed
    this.raw = 0; // and as it came
    this.out = new Float32Array(640);
    this.n = 0;
  }
  process([input]) {
    const c = input[0];
    if (!c) return true;
    const len = c.length, x = new Float32Array(len);
    // smoothed over 3 samples (what is above 8 kHz would fold back)
    for (let i = 0; i < len; i++) x[i] = this.step >= 2 ? ((i ? c[i - 1] : this.raw) + c[i] + (i + 1 < len ? c[i + 1] : c[i])) / 3 : c[i];
    let t = this.at;
    while (t < len - 1) {
      const k = Math.floor(t), a = k < 0 ? this.last : x[k];
      this.out[this.n++] = a + (x[k + 1] - a) * (t - k);
      if (this.n === this.out.length) { this.port.postMessage(this.out, [this.out.buffer]); this.out = new Float32Array(640); this.n = 0; }
      t += this.step;
    }
    this.at = t - len;
    this.last = x[len - 1];
    this.raw = c[len - 1];
    return true;
  }
}
registerProcessor('mic', Mic);
