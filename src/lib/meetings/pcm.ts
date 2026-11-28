/** Meeting audio on the wire: PCM16LE, 16 kHz, mono. */
export const TARGET_RATE = 16_000;

/**
 * Float samples at `inRate` → PCM16 at 16 kHz by linear interpolation, clamped to full scale.
 * Output length is round(input.length × 16000 / inRate), so one second of input (inRate samples)
 * always gives exactly 16 000 samples = 32 000 bytes.
 *
 * `public/worklets/pcm16-worklet.js` carries an inline copy of this function (a worklet cannot import
 * app modules): keep the two identical.
 */
export function downsampleToPcm16(input: Float32Array, inRate: number): Int16Array {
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
