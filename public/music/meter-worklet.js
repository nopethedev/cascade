/* AudioWorklet peak meter. Runs in the audio thread so clipping after the
 * master limiter is detected even when the main thread is busy. */

class CascadeMeterProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.peak = 0;
    this.frames = 0;
    this.reportedAt = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (input && input.length) {
      for (let channel = 0; channel < input.length; channel += 1) {
        const data = input[channel];
        for (let i = 0; i < data.length; i += 1) {
          const value = Math.abs(data[i]);
          if (value > this.peak) this.peak = value;
        }
      }
    }
    this.frames += 128;
    if (this.frames >= 2048) {
      this.port.postMessage({ peak: this.peak, time: currentTime });
      this.peak = 0;
      this.frames = 0;
      this.reportedAt = currentTime;
    }
    return true;
  }
}

registerProcessor('cascade-meter', CascadeMeterProcessor);
