// Web Audio converts each MediaStream to the context rate before mixing to mono.
// Carry fractional samples across render quanta if the device forces a different rate.
class SpeechPCM extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Float32Array(1600);
    this.count = this.sum = this.phase = this.peak = 0;
    this.port.onmessage = () => {
      this.flush();
      this.port.postMessage(null);
      this.done = true;
    };
  }
  flush() {
    if (!this.count) return;
    const samples = this.frame.slice(0,this.count);
    this.port.postMessage({samples,level:Math.min(1,this.peak * 4)},[samples.buffer]);
    this.count = this.peak = 0;
  }
  process(inputs) {
    if (this.done) return false;
    const mono = inputs[0]?.[0];
    if (!mono) return true;
    for (let i = 0; i < mono.length; i++) {
      let left = 16000;
      while (left) {
        const weight = Math.min(left,sampleRate - this.phase);
        this.sum += mono[i] * weight;
        left -= weight;
        this.phase += weight;
        if (this.phase === sampleRate) {
          const value = this.sum / sampleRate;
          this.frame[this.count++] = value;
          this.peak = Math.max(this.peak, Math.abs(value));
          this.phase = this.sum = 0;
          if (this.count === this.frame.length) this.flush();
        }
      }
    }
    return true;
  }
}
registerProcessor('crewlink-pcm', SpeechPCM);
