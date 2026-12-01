/* Cascade Music Studio — starter sample library.
 *
 * The samples are original, generated deterministically from code in this
 * file and released as CC0-1.0. They are written to the instance data
 * directory on first use instead of being committed as binaries, so the
 * repository stays small while every install ships the same licensed set.
 *
 * Regenerate with: node scripts/generate-music-library.mjs [outputDir] */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { encodeWav, decodeWav } from '../../public/music/dsp.mjs';

const SR = 44100;
const LICENSE = 'CC0-1.0';
const ATTRIBUTION = 'Cascade Music Studio (original generated sample)';

let seed = 0x9e3779b9;
function rand() {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
}
function resetSeed(value) {
  seed = value >>> 0;
}

const clamp = (v) => Math.max(-1, Math.min(1, v));

function noiseBurst(seconds, { decay = 0.1, attack = 0.001, lowpass = 1, highpass = 0 } = {}) {
  const length = Math.max(1, Math.round(seconds * SR));
  const out = new Float32Array(length);
  let lp = 0;
  let prev = 0;
  const lpCoef = Math.min(0.99, lowpass);
  const hpCoef = Math.min(0.99, highpass);
  for (let i = 0; i < length; i += 1) {
    const t = i / SR;
    const raw = rand() * 2 - 1;
    lp += (raw - lp) * lpCoef;
    const hp = lpCoef > 0 ? lp : raw;
    prev = hp - prev * hpCoef;
    const env = Math.min(1, t / attack) * Math.exp(-t / Math.max(0.001, decay));
    out[i] = clamp(prev * env);
  }
  return out;
}

function sineSweep(seconds, from, to, { decay = 0.3, harmonics = 1 } = {}) {
  const length = Math.round(seconds * SR);
  const out = new Float32Array(length);
  let phase = 0;
  for (let i = 0; i < length; i += 1) {
    const t = i / SR;
    const f = from + (to - from) * (1 - Math.exp(-t / Math.max(0.001, decay)));
    phase += (2 * Math.PI * f) / SR;
    out[i] = clamp((Math.sin(phase) + Math.sin(phase * 2) * harmonics * 0.25) * Math.exp(-t / (seconds * 0.8)));
  }
  return out;
}

function mixInto(target, source, offsetSamples, gain = 1) {
  for (let i = 0; i < source.length; i += 1) {
    const index = offsetSamples + i;
    if (index >= 0 && index < target.length) target[index] = clamp(target[index] + source[i] * gain);
  }
}

function makeBuffer(seconds) {
  return new Float32Array(Math.round(seconds * SR));
}

function drums() {
  const items = [];
  resetSeed(11);
  items.push({ id: 'kick-deep', name: 'Kick Deep', category: 'drums', duration: 0.5, data: (() => {
    const a = sineSweep(0.5, 160, 42, { decay: 0.06, harmonics: 0.2 });
    const click = noiseBurst(0.02, { decay: 0.006, lowpass: 0.4 });
    const out = makeBuffer(0.5);
    mixInto(out, a, 0, 0.95);
    mixInto(out, click, 0, 0.25);
    return out;
  })() });
  items.push({ id: 'kick-punch', name: 'Kick Punch', category: 'drums', duration: 0.35, data: (() => {
    const a = sineSweep(0.35, 220, 55, { decay: 0.035, harmonics: 0.35 });
    const click = noiseBurst(0.015, { decay: 0.004, lowpass: 0.5 });
    const out = makeBuffer(0.35);
    mixInto(out, a, 0, 0.85);
    mixInto(out, click, 0, 0.4);
    return out;
  })() });
  items.push({ id: 'snare-tight', name: 'Snare Tight', category: 'drums', duration: 0.4, data: (() => {
    const tone = sineSweep(0.12, 220, 160, { decay: 0.04 });
    const body = noiseBurst(0.28, { decay: 0.09, lowpass: 0.75, highpass: 0.6 });
    const out = makeBuffer(0.4);
    mixInto(out, tone, 0, 0.4);
    mixInto(out, body, 0, 0.65);
    return out;
  })() });
  items.push({ id: 'snare-room', name: 'Snare Room', category: 'drums', duration: 0.7, data: (() => {
    const tone = sineSweep(0.15, 190, 140, { decay: 0.05 });
    const body = noiseBurst(0.65, { decay: 0.23, lowpass: 0.55, highpass: 0.45 });
    const out = makeBuffer(0.7);
    mixInto(out, tone, 0, 0.35);
    mixInto(out, body, 0, 0.6);
    return out;
  })() });
  items.push({ id: 'clap', name: 'Clap', category: 'drums', duration: 0.5, data: (() => {
    const out = makeBuffer(0.5);
    for (let i = 0; i < 3; i += 1) {
      mixInto(out, noiseBurst(0.12, { decay: 0.035, lowpass: 0.8, highpass: 0.55 }), Math.round(i * 0.013 * SR), 0.55);
    }
    mixInto(out, noiseBurst(0.3, { decay: 0.09, lowpass: 0.6, highpass: 0.5 }), Math.round(0.045 * SR), 0.4);
    return out;
  })() });
  items.push({ id: 'hat-closed', name: 'Closed Hat', category: 'drums', duration: 0.12, data: noiseBurst(0.12, { decay: 0.03, lowpass: 0.02, highpass: 0.82 }) });
  items.push({ id: 'hat-open', name: 'Open Hat', category: 'drums', duration: 0.6, data: noiseBurst(0.6, { decay: 0.22, lowpass: 0.02, highpass: 0.8 }) });
  items.push({ id: 'rim', name: 'Rimshot', category: 'drums', duration: 0.18, data: (() => {
    const out = makeBuffer(0.18);
    mixInto(out, noiseBurst(0.05, { decay: 0.012, lowpass: 0.65, highpass: 0.5 }), 0, 0.6);
    mixInto(out, sineSweep(0.05, 1800, 1400, { decay: 0.02 }), 0, 0.25);
    return out;
  })() });
  items.push({ id: 'tom', name: 'Tom', category: 'drums', duration: 0.5, data: sineSweep(0.5, 190, 92, { decay: 0.12, harmonics: 0.3 }) });
  items.push({ id: 'crash', name: 'Crash', category: 'drums', duration: 1.8, data: noiseBurst(1.8, { decay: 0.55, lowpass: 0.02, highpass: 0.75 }) });
  items.push({ id: 'shaker', name: 'Shaker', category: 'drums', duration: 0.2, data: (() => {
    const out = noiseBurst(0.2, { decay: 0.04, lowpass: 0.1, highpass: 0.7 });
    for (let i = 0; i < out.length; i += 1) out[i] *= Math.min(1, i / (SR * 0.005));
    return out;
  })() });
  return items;
}

function bassNote(freq, seconds, gain = 1) {
  const len = Math.round(seconds * SR);
  const out = new Float32Array(len);
  let phase = 0;
  let lp = 0;
  for (let i = 0; i < len; i += 1) {
    const t = i / SR;
    const env = Math.min(1, t / 0.01) * Math.exp(-t / (seconds * 0.55));
    phase += (2 * Math.PI * freq) / SR;
    const saw = ((phase / (2 * Math.PI)) % 1) * 2 - 1;
    lp += (saw - lp) * 0.12;
    out[i] = clamp((Math.sin(phase) * 0.6 + lp * 0.5) * env * gain);
  }
  return out;
}

function chordPad(freqs, seconds, gain = 1) {
  const len = Math.round(seconds * SR);
  const out = new Float32Array(len);
  const phases = freqs.map(() => rand() * Math.PI * 2);
  for (let i = 0; i < len; i += 1) {
    const t = i / SR;
    const env = Math.min(1, t / 0.25) * Math.min(1, Math.max(0, (seconds - t) / 0.4));
    let value = 0;
    freqs.forEach((freq, index) => {
      phases[index] += (2 * Math.PI * freq) / SR;
      value += Math.sin(phases[index]) * 0.22 + Math.sin(phases[index] * 2.002) * 0.06;
    });
    out[i] = clamp(value * env * gain * 0.8);
  }
  return out;
}

function loops() {
  const items = [];
  resetSeed(23);
  // 120 BPM drum loop, 2 bars.
  const bpm = 120;
  const beat = 60 / bpm;
  const bars = 2;
  const len = Math.round(beat * 4 * bars * SR);
  const loop = new Float32Array(len);
  const kick = sineSweep(0.4, 150, 45, { decay: 0.05 });
  const snare = (() => {
    const out = makeBuffer(0.3);
    mixInto(out, noiseBurst(0.25, { decay: 0.08, lowpass: 0.7, highpass: 0.55 }), 0, 0.6);
    mixInto(out, sineSweep(0.12, 190, 150, { decay: 0.04 }), 0, 0.3);
    return out;
  })();
  const hat = noiseBurst(0.08, { decay: 0.02, lowpass: 0.05, highpass: 0.8 });
  for (let bar = 0; bar < bars; bar += 1) {
    for (let step = 0; step < 16; step += 1) {
      const at = Math.round((bar * 16 + step) * (beat / 4) * SR);
      if (step % 4 === 0) mixInto(loop, kick, at, 0.8);
      if (step === 4 || step === 12) mixInto(loop, snare, at, 0.65);
      if (step % 2 === 0) mixInto(loop, hat, at, step % 4 === 2 ? 0.35 : 0.5);
    }
  }
  items.push({ id: 'loop-drums-120', name: 'Drum Loop 120', category: 'loops', bpm, bars, duration: len / SR, data: loop });

  // 100 BPM bass loop, 2 bars.
  const bassBpm = 100;
  const bassBeat = 60 / bassBpm;
  const bassLen = Math.round(bassBeat * 8 * SR);
  const bassLoop = new Float32Array(bassLen);
  const notes = [55, 55, 82.41, 73.42, 55, 55, 98, 82.41];
  notes.forEach((freq, i) => {
    const at = Math.round((i * bassBeat) / 2 * SR);
    mixInto(bassLoop, bassNote(freq, bassBeat * 0.55), at, 0.75);
  });
  items.push({ id: 'loop-bass-100', name: 'Bass Loop 100', category: 'loops', bpm: bassBpm, bars: 2, duration: bassLen / SR, data: bassLoop });

  // 90 BPM chord loop, 4 bars (Cmaj7 – Am7 – Fmaj7 – G).
  const chordBpm = 90;
  const chordBeat = 60 / chordBpm;
  const chordLen = Math.round(chordBeat * 16 * SR);
  const chords = new Float32Array(chordLen);
  const progression = [
    [130.81, 164.81, 196.0, 246.94],
    [110.0, 130.81, 164.81, 196.0],
    [87.31, 110.0, 130.81, 164.81],
    [98.0, 123.47, 146.83, 196.0],
  ];
  progression.forEach((freqs, i) => {
    const at = Math.round(i * 4 * chordBeat * SR);
    mixInto(chords, chordPad(freqs, chordBeat * 4), at, 0.9);
  });
  items.push({ id: 'loop-chords-90', name: 'Dream Chords 90', category: 'loops', bpm: chordBpm, bars: 4, duration: chordLen / SR, data: chords });

  // Percussion loop, 120 BPM, 2 bars.
  const percLen = len;
  const perc = new Float32Array(percLen);
  const shaker = noiseBurst(0.09, { decay: 0.025, lowpass: 0.1, highpass: 0.75 });
  const rim = noiseBurst(0.05, { decay: 0.012, lowpass: 0.65, highpass: 0.5 });
  for (let step = 0; step < 32; step += 1) {
    const at = Math.round(step * (beat / 4) * SR);
    if (step % 2 === 1) mixInto(perc, shaker, at, 0.35);
    if (step % 8 === 3) mixInto(perc, rim, at, 0.45);
    if (step % 8 === 6) mixInto(perc, shaker, at, 0.5);
  }
  items.push({ id: 'loop-percussion-120', name: 'Percussion Loop 120', category: 'loops', bpm, bars: 2, duration: percLen / SR, data: perc });
  return items;
}

function effects() {
  const items = [];
  resetSeed(41);
  items.push({ id: 'sfx-riser', name: 'Riser', category: 'sfx', duration: 3, data: (() => {
    const out = makeBuffer(3);
    const noise = noiseBurst(3, { decay: 4, lowpass: 0.22, highpass: 0.3 });
    let phase = 0;
    for (let i = 0; i < out.length; i += 1) {
      const t = i / SR;
      const f = 90 * 2 ** (t * 2.1);
      phase += (2 * Math.PI * f) / SR;
      const env = (t / 3) ** 2;
      out[i] = clamp((Math.sin(phase) * 0.25 + noise[i] * 0.6) * env);
    }
    return out;
  })() });
  items.push({ id: 'sfx-impact', name: 'Impact', category: 'sfx', duration: 2.2, data: (() => {
    const out = makeBuffer(2.2);
    mixInto(out, sineSweep(2.2, 90, 34, { decay: 0.5, harmonics: 0.4 }), 0, 0.9);
    mixInto(out, noiseBurst(1.6, { decay: 0.35, lowpass: 0.25, highpass: 0.2 }), 0, 0.6);
    return out;
  })() });
  items.push({ id: 'sfx-laser', name: 'Laser', category: 'sfx', duration: 0.45, data: (() => {
    const out = makeBuffer(0.45);
    let phase = 0;
    for (let i = 0; i < out.length; i += 1) {
      const t = i / SR;
      const f = 2400 * Math.exp(-t * 9) + 120;
      phase += (2 * Math.PI * f) / SR;
      out[i] = clamp(Math.sign(Math.sin(phase)) * 0.35 * Math.exp(-t * 6));
    }
    return out;
  })() });
  items.push({ id: 'sfx-sweep', name: 'Air Sweep', category: 'sfx', duration: 2.5, data: (() => {
    const out = makeBuffer(2.5);
    const noise = noiseBurst(2.5, { decay: 6, lowpass: 0.4, highpass: 0.5 });
    let lp = 0;
    for (let i = 0; i < out.length; i += 1) {
      const t = i / SR;
      const cutoff = 0.02 + 0.5 * (0.5 - 0.5 * Math.cos((Math.PI * t) / 2.5));
      lp += (noise[i] - lp) * cutoff;
      out[i] = clamp(lp * 1.4);
    }
    return out;
  })() });
  items.push({ id: 'sfx-vinyl', name: 'Vinyl Crackle', category: 'sfx', duration: 4, data: (() => {
    const out = makeBuffer(4);
    for (let i = 0; i < out.length; i += 1) {
      const t = i / SR;
      const crackle = rand() < 0.0009 ? (rand() * 2 - 1) * 0.7 : 0;
      out[i] = clamp(crackle + Math.sin(2 * Math.PI * 50 * t) * 0.01 + (rand() * 2 - 1) * 0.006);
    }
    return out;
  })() });
  return items;
}

export function libraryItems() {
  return [...drums(), ...loops(), ...effects()];
}

export function libraryDir() {
  const override = process.env.MUSIC_LIBRARY_DIR;
  if (override) return path.resolve(override);
  return path.resolve(path.dirname(config.dbPath), 'music-library');
}

let cached = null;

/** Create every sample on disk (once per process) and return metadata. */
export function ensureLibrary() {
  if (cached) return cached;
  const dir = libraryDir();
  fs.mkdirSync(dir, { recursive: true });
  const items = libraryItems().map((item) => {
    const filename = `${item.id}.wav`;
    const target = path.join(dir, filename);
    if (!fs.existsSync(target) || fs.statSync(target).size < 44) {
      fs.writeFileSync(target, Buffer.from(encodeWav([item.data], SR, 16)));
    }
    return {
      id: item.id,
      name: item.name,
      category: item.category,
      bpm: item.bpm || null,
      bars: item.bars || null,
      duration: Math.round(item.duration * 1000) / 1000,
      sampleRate: SR,
      channels: 1,
      license: LICENSE,
      attribution: ATTRIBUTION,
      file: target,
      url: `/api/music/library/${item.id}`,
    };
  });
  cached = items;
  return items;
}

export function libraryItem(id) {
  return ensureLibrary().find((item) => item.id === id) || null;
}

export function libraryBuffer(id) {
  const item = libraryItem(id);
  if (!item) return null;
  const bytes = fs.readFileSync(item.file);
  const decoded = decodeWav(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  return { ...decoded, name: item.name };
}

export { LICENSE as MUSIC_LIBRARY_LICENSE, ATTRIBUTION as MUSIC_LIBRARY_ATTRIBUTION };

// Allow `node scripts/generate-music-library.mjs` to pre-generate files.
const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isDirectRun) {
  const target = process.argv[2];
  if (target) process.env.MUSIC_LIBRARY_DIR = target;
  const items = ensureLibrary();
  console.log(`Generated ${items.length} CC0 samples in ${libraryDir()}`);
  for (const item of items) console.log(`  ${item.id.padEnd(22)} ${item.duration.toFixed(2)}s`);
}
