/* Meeting recorder AudioWorklet: mono input at the context rate → 1 s chunks of PCM16LE 16 kHz (32 000 bytes).
 * It buffers exactly one second of input (sampleRate samples) and downsamples the whole second, so every
 * chunk is exactly 16 000 samples (per-128-frame downsampling would drift). port "flush" posts the last
 * partial second (the recorder pads it to 32 000 bytes) and then { flushed: true }.
 * downsampleToPcm16 is an inline copy of src/lib/meetings/pcm.ts — keep them identical. */

const TARGET_RATE = 16000;

function downsampleToPcm16(input, inRate) {
  const outLen = Math.round((input.length * TARGET_RATE) / inRate);
  const out = new Int16Array(outLen);
  const step = inRate / TARGET_RATE;
  const last = input.length - 1;
  for (let i = 0; i < outLen; i++) {
    const pos = i * step;
    const i0 = Math.min(Math.floor(pos), last);
    const i1 = Math.min(i0 + 1, last);
    const frac = pos - i0;
    let v = input[i0] + (input[i1] - input[i0]) * frac;
    if (v > 1) v = 1;
    else if (v < -1) v = -1;
    out[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
  }
  return out;
}

class Pcm16Chunker extends AudioWorkletProcessor {
  constructor() {
    super();
    this.rate = Math.round(sampleRate);
    this.buf = new Float32Array(this.rate);
    this.len = 0;
    this.port.onmessage = (e) => {
      if (e.data !== "flush") return;
      if (this.len > 0) this.post(this.buf.subarray(0, this.len));
      this.len = 0;
      this.port.postMessage({ flushed: true });
    };
  }

  post(samples) {
    const pcm = downsampleToPcm16(samples, this.rate);
    this.port.postMessage({ pcm: pcm.buffer }, [pcm.buffer]);
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    let i = 0;
    while (i < ch.length) {
      const n = Math.min(ch.length - i, this.rate - this.len);
      this.buf.set(ch.subarray(i, i + n), this.len);
      this.len += n;
      i += n;
      if (this.len === this.rate) {
        this.post(this.buf);
        this.len = 0;
      }
    }
    return true;
  }
}

registerProcessor("pcm16-chunker", Pcm16Chunker);
