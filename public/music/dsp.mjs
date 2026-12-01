/* Cascade Music Studio — pure DSP helpers.
 *
 * These functions are used by the browser editor, the browser exporter and the
 * Node renderer. Nothing here touches the DOM or Node APIs, so the same PCM
 * operations run on a microphone recording and inside an offline render. */

export const clamp = (value, min, max) => Math.min(max, Math.max(min, Number(value) || 0));
export const midiToHz = (pitch) => 440 * 2 ** ((Number(pitch) - 69) / 12);
export const dbToGain = (db) => 10 ** (Number(db) / 20);
export const gainToDb = (gain) => 20 * Math.log10(Math.max(1e-8, Number(gain)));

export function hann(length) {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) out[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (length - 1));
  return out;
}

export function resampleChannel(input, ratio) {
  if (!input?.length) return new Float32Array(0);
  if (Math.abs(ratio - 1) < 1e-6) return input.slice();
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const source = i * ratio;
    const i0 = Math.floor(source);
    const i1 = Math.min(input.length - 1, i0 + 1);
    const t = source - i0;
    out[i] = input[i0] * (1 - t) + input[i1] * t;
  }
  return out;
}

/** Overlap-add time stretch. rate > 1 makes the sample longer without pitch change. */
export function timeStretchChannel(input, rate, grain = 2048) {
  if (!input?.length) return new Float32Array(0);
  if (Math.abs(rate - 1) < 1e-6) return input.slice();
  const outLength = Math.max(1, Math.round(input.length * rate));
  const hopOut = Math.max(64, Math.floor(grain / 2));
  const hopIn = hopOut / rate;
  const window = hann(grain);
  const out = new Float32Array(outLength);
  const weight = new Float32Array(outLength);
  let inPos = 0;
  for (let outPos = 0; outPos < outLength; outPos += hopOut) {
    const start = Math.round(inPos);
    for (let i = 0; i < grain; i += 1) {
      const target = outPos + i;
      if (target >= outLength) break;
      const source = start + i;
      const sample = source >= 0 && source < input.length ? input[source] : 0;
      out[target] += sample * window[i];
      weight[target] += window[i];
    }
    inPos += hopIn;
  }
  for (let i = 0; i < outLength; i += 1) {
    if (weight[i] > 1e-4) out[i] /= Math.max(0.35, weight[i]);
  }
  return out;
}

/** Pitch shift with a resample followed by an overlap-add stretch that restores length. */
export function pitchShiftChannel(input, semitones) {
  if (!input?.length || !semitones) return input?.slice() || new Float32Array(0);
  const ratio = 2 ** (Number(semitones) / 12);
  const resampled = resampleChannel(input, ratio);
  return timeStretchChannel(resampled, ratio);
}

export function transformChannels(channels, { semitones = 0, stretch = 1 } = {}) {
  let out = channels.map((channel) => (channel instanceof Float32Array ? channel : Float32Array.from(channel || [])));
  if (semitones) out = out.map((channel) => pitchShiftChannel(channel, semitones));
  if (stretch && Math.abs(stretch - 1) > 1e-6) out = out.map((channel) => timeStretchChannel(channel, stretch));
  return out;
}

/* ------------------------------------------------------------------------- */
/* Transfer curves (used by both Web Audio contexts)                         */
/* ------------------------------------------------------------------------- */

export function compressorCurve({ threshold = -22, ratio = 4, knee = 12, makeup = 4 } = {}, samples = 4096) {
  const curve = new Float32Array(samples);
  const thr = Number(threshold);
  const rat = Math.max(1, Number(ratio));
  const kn = Math.max(0.001, Number(knee));
  const makeupGain = dbToGain(Number(makeup) || 0);
  for (let i = 0; i < samples; i += 1) {
    const x = (i / (samples - 1)) * 2 - 1;
    const a = Math.abs(x);
    if (a < 1e-7) continue;
    const db = gainToDb(a);
    let outDb = db;
    if (db > thr + kn / 2) outDb = thr + (db - thr) / rat;
    else if (db > thr - kn / 2) {
      const d = db - thr + kn / 2;
      outDb = db + ((1 / rat - 1) * d * d) / (2 * kn);
    }
    const out = Math.min(1, dbToGain(outDb) * makeupGain);
    curve[i] = Math.sign(x) * out;
  }
  return curve;
}

export function limiterCurve({ ceiling = -0.6 } = {}, samples = 4096) {
  const curve = new Float32Array(samples);
  const t = Math.min(0.999, Math.max(0.01, dbToGain(Number(ceiling))));
  const knee = t * 0.7;
  for (let i = 0; i < samples; i += 1) {
    const x = (i / (samples - 1)) * 2 - 1;
    const a = Math.abs(x);
    let out;
    if (a <= knee) out = a;
    else out = knee + (t - knee) * Math.tanh((a - knee) / Math.max(1e-4, t - knee));
    curve[i] = Math.sign(x) * Math.min(t, out);
  }
  return curve;
}

export function gateCurve({ threshold = -46, floor = 0 } = {}, samples = 4096) {
  const curve = new Float32Array(samples);
  const t = Math.max(1e-5, dbToGain(Number(threshold)));
  const low = t * 0.88;
  const high = t * 1.12;
  const fl = Math.max(0, Math.min(1, Number(floor) || 0));
  for (let i = 0; i < samples; i += 1) {
    const x = (i / (samples - 1)) * 2 - 1;
    const a = Math.abs(x);
    const tRaw = Math.max(0, Math.min(1, (a - low) / Math.max(1e-6, high - low)));
    const open = tRaw * tRaw * (3 - 2 * tRaw);
    curve[i] = Math.sign(x) * a * (fl + (1 - fl) * open);
  }
  return curve;
}

export function distortionCurve({ drive = 10 } = {}, samples = 4096) {
  const curve = new Float32Array(samples);
  const d = Math.max(1, Number(drive));
  const norm = Math.tanh(d);
  for (let i = 0; i < samples; i += 1) {
    const x = (i / (samples - 1)) * 2 - 1;
    curve[i] = Math.tanh(d * x) / norm;
  }
  return curve;
}

/* ------------------------------------------------------------------------- */
/* WAV                                                                       */
/* ------------------------------------------------------------------------- */

export function encodeWav(channels, sampleRate = 44100, bitDepth = 16) {
  const list = Array.isArray(channels) ? channels : [channels];
  const channelCount = Math.max(1, Math.min(8, list.length));
  const frames = list[0]?.length || 0;
  const bytesPerSample = bitDepth === 32 ? 4 : bitDepth === 24 ? 3 : 2;
  const isFloat = bitDepth === 32;
  const dataSize = frames * channelCount * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeString = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeString(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, isFloat ? 3 : 1, true);
  view.setUint16(22, channelCount, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channelCount * bytesPerSample, true);
  view.setUint16(32, channelCount * bytesPerSample, true);
  view.setUint16(34, bitDepth, true);
  writeString(36, 'data');
  view.setUint32(40, dataSize, true);
  const clampSample = (value) => Math.max(-1, Math.min(1, Number(value) || 0));
  let offset = 44;
  for (let frame = 0; frame < frames; frame += 1) {
    for (let ch = 0; ch < channelCount; ch += 1) {
      const value = clampSample(list[ch]?.[frame] ?? 0);
      if (isFloat) {
        view.setFloat32(offset, value, true);
      } else if (bitDepth === 24) {
        const int = Math.round(Math.max(-0.999999, Math.min(0.999999, value)) * 8388607);
        view.setUint8(offset, int & 0xff);
        view.setUint8(offset + 1, (int >> 8) & 0xff);
        view.setUint8(offset + 2, (int >> 16) & 0xff);
      } else {
        view.setInt16(offset, Math.round(value * (value < 0 ? 32768 : 32767)), true);
      }
      offset += bytesPerSample;
    }
  }
  return buffer;
}

export function decodeWav(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  const readString = (offset, length) => {
    let text = '';
    for (let i = 0; i < length; i += 1) text += String.fromCharCode(view.getUint8(offset + i));
    return text;
  };
  if (readString(0, 4) !== 'RIFF' || readString(8, 4) !== 'WAVE') throw new Error('not a WAV file');
  let offset = 12;
  let fmt = null;
  let data = null;
  while (offset + 8 <= view.byteLength) {
    const id = readString(offset, 4);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (id === 'fmt ') {
      fmt = {
        format: view.getUint16(start, true),
        channels: view.getUint16(start + 2, true),
        sampleRate: view.getUint32(start + 4, true),
        bits: view.getUint16(start + 14, true),
      };
    } else if (id === 'data') {
      data = { start, size: Math.min(size, view.byteLength - start) };
    }
    offset = start + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('invalid WAV file');
  const bytes = fmt.bits / 8;
  const frames = Math.floor(data.size / (bytes * fmt.channels));
  const channels = Array.from({ length: fmt.channels }, () => new Float32Array(frames));
  let cursor = data.start;
  for (let frame = 0; frame < frames; frame += 1) {
    for (let ch = 0; ch < fmt.channels; ch += 1) {
      let value = 0;
      if (fmt.format === 3 && fmt.bits === 32) value = view.getFloat32(cursor, true);
      else if (fmt.bits === 16) value = view.getInt16(cursor, true) / 32768;
      else if (fmt.bits === 24) {
        const b0 = view.getUint8(cursor);
        const b1 = view.getUint8(cursor + 1);
        const b2 = view.getUint8(cursor + 2);
        const int = (b2 << 16) | (b1 << 8) | b0;
        value = (int & 0x800000 ? int - 0x1000000 : int) / 8388608;
      } else if (fmt.bits === 32) value = view.getInt32(cursor, true) / 2147483648;
      else if (fmt.bits === 8) value = (view.getUint8(cursor) - 128) / 128;
      channels[ch][frame] = value;
      cursor += bytes;
    }
  }
  return { channels, sampleRate: fmt.sampleRate, bits: fmt.bits, format: fmt.format };
}

export function audioBufferToWav(audioBuffer, bitDepth = 16) {
  const channels = [];
  for (let ch = 0; ch < audioBuffer.numberOfChannels; ch += 1) channels.push(audioBuffer.getChannelData(ch));
  return encodeWav(channels, audioBuffer.sampleRate, bitDepth);
}

export function peakOf(channels) {
  let peak = 0;
  for (const channel of channels || []) {
    for (let i = 0; i < channel.length; i += 1) peak = Math.max(peak, Math.abs(channel[i]));
  }
  return peak;
}

export function rmsOf(channels) {
  let sum = 0;
  let count = 0;
  for (const channel of channels || []) {
    for (let i = 0; i < channel.length; i += 1) {
      sum += channel[i] * channel[i];
      count += 1;
    }
  }
  return count ? Math.sqrt(sum / count) : 0;
}
