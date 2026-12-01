/* Cascade Music Studio — shared audio engine.
 *
 * One graph builder, three hosts:
 *   • browser live playback (AudioContext + look-ahead scheduler)
 *   • browser offline export (native OfflineAudioContext)
 *   • Node render/MCP export (web-audio-engine OfflineAudioContext)
 *
 * Only node types implemented by both Web Audio and web-audio-engine are
 * used: oscillator, gain, biquad, delay, waveshaper, buffer source, stereo
 * panner, channel splitter/merger and constant source. Convolver and
 * DynamicsCompressor are intentionally avoided because the Node renderer
 * treats them as pass-through, which would make exports disagree with the
 * preview. Reverb is a feedback delay network and dynamics use static
 * transfer curves, both built from supported nodes. */

import {
  eventsBetween, projectEndBeat, secondsPerBeat, trackById, instrumentById, patternById,
  automationFor, automationValue, hasSolo,
} from './schema.mjs';
import { compressorCurve, limiterCurve, gateCurve, distortionCurve, dbToGain, midiToHz, transformChannels } from './dsp.mjs';

const MIN_GAIN = 0.0001;

export function createNoiseBuffer(ctx, seconds = 2, seed = 0x51f15e) {
  const length = Math.max(1, Math.round(ctx.sampleRate * seconds));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  let state = seed >>> 0;
  for (let i = 0; i < length; i += 1) {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    data[i] = (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  }
  return buffer;
}

function reverseBuffer(ctx, buffer) {
  const out = ctx.createBuffer(buffer.numberOfChannels, buffer.length, buffer.sampleRate);
  for (let ch = 0; ch < buffer.numberOfChannels; ch += 1) {
    const source = buffer.getChannelData(ch);
    const target = out.getChannelData(ch);
    for (let i = 0, j = source.length - 1; i < source.length; i += 1, j -= 1) target[i] = source[j];
  }
  return out;
}

function makeBuffer(ctx, channels, sampleRate) {
  const buffer = ctx.createBuffer(channels.length, channels[0]?.length || 1, sampleRate);
  channels.forEach((data, i) => buffer.getChannelData(i).set(data));
  return buffer;
}

/**
 * Build the persistent part of the project: master, returns, per-track
 * channel strips, effect chains and an index of automatable AudioParams.
 */
export function createGraph(ctx, project, opts = {}) {
  const masterIn = ctx.createGain();
  const masterOut = ctx.createGain();
  const noise = createNoiseBuffer(ctx);
  const automation = new Map();
  const effectNodes = new Map();
  const state = { ctx, project, noise, automation, assets: opts.assets || new Map(), bufferCache: new Map(), effectNodes, soloTrackId: opts.soloTrackId || null };

  const masterChain = buildEffectChain(ctx, project.mixer.master.effects || [], state, 'master');
  masterIn.connect(masterChain.input);
  masterChain.output.connect(masterOut);
  masterOut.gain.value = project.mixer.master.volume;
  masterOut.connect(opts.destination || ctx.destination);

  const returns = {};
  for (const [id, ret] of Object.entries(project.mixer.returns || {})) {
    const input = ctx.createGain();
    const chain = buildEffectChain(ctx, ret.effects || [], state, `return:${id}`);
    const gain = ctx.createGain();
    input.connect(chain.input);
    chain.output.connect(gain);
    gain.gain.value = Math.max(0, Number(ret.gain) || 0);
    gain.connect(masterIn);
    returns[id] = { input, gain, chain };
  }

  const channels = new Map();
  const solo = hasSolo(project);
  for (const track of project.tracks) {
    const channel = project.mixer.channels[track.id] || {};
    const instrument = instrumentById(project, track.instrumentId);
    const instrumentInput = ctx.createGain();
    instrumentInput.gain.value = instrument ? instrument.params.level : 1;
    const tone = ctx.createBiquadFilter();
    tone.type = 'lowpass';
    tone.frequency.value = 20000;
    tone.Q.value = 0.4;
    const chain = buildEffectChain(ctx, channel.effects || [], state, `track:${track.id}`);
    const pan = ctx.createStereoPanner();
    pan.pan.value = Number(channel.pan) || 0;
    const fader = ctx.createGain();
    const audible = opts.soloTrackId
      ? track.id === opts.soloTrackId
      : !channel.mute && (!solo || channel.solo);
    fader.gain.value = audible ? Number(channel.gain ?? 0.8) : 0;

    instrumentInput.connect(tone);
    tone.connect(chain.input);
    chain.output.connect(pan);
    pan.connect(fader);
    fader.connect(masterIn);

    const sends = {};
    if (returns.reverb) {
      const send = ctx.createGain();
      send.gain.value = Math.max(0, Number(channel.sends?.reverb) || 0);
      fader.connect(send);
      send.connect(returns.reverb.input);
      sends.reverb = send;
    }
    if (returns.delay) {
      const send = ctx.createGain();
      send.gain.value = Math.max(0, Number(channel.sends?.delay) || 0);
      fader.connect(send);
      send.connect(returns.delay.input);
      sends.delay = send;
    }

    channels.set(track.id, { instrumentInput, tone, chain, pan, fader, sends });
    automation.set(`track.${track.id}.volume`, { param: fader.gain, min: 0, max: 2 });
    automation.set(`track.${track.id}.pan`, { param: pan.pan, min: -1, max: 1 });
    automation.set(`track.${track.id}.cutoff`, { param: tone.frequency, min: 40, max: 20000 });
    if (instrument) {
      automation.set(`instrument.${instrument.id}.volume`, { param: instrumentInput.gain, min: 0, max: 2 });
    }
  }
  automation.set('master.volume', { param: masterOut.gain, min: 0, max: 2 });

  const graph = {
    ...state,
    masterIn,
    masterOut,
    returns,
    channels,
    automation,
    cleanup() {
      try { masterIn.disconnect(); } catch { /* already gone */ }
      try { masterOut.disconnect(); } catch { /* already gone */ }
      for (const ch of channels.values()) {
        try { ch.instrumentInput.disconnect(); ch.tone.disconnect(); ch.chain.output.disconnect(); ch.pan.disconnect(); ch.fader.disconnect(); } catch { /* ignore */ }
        for (const send of Object.values(ch.sends)) { try { send.disconnect(); } catch { /* ignore */ } }
      }
      for (const ret of Object.values(returns)) {
        try { ret.input.disconnect(); ret.gain.disconnect(); } catch { /* ignore */ }
      }
    },
  };
  return graph;
}

/* ------------------------------------------------------------------------- */
/* Effect chains                                                             */
/* ------------------------------------------------------------------------- */

function buildEffectChain(ctx, effects, state, scope = '') {
  const input = ctx.createGain();
  let cursor = input;
  for (const fx of effects || []) {
    if (!fx || fx.enabled === false) continue;
    const built = buildEffect(ctx, fx, state, scope);
    if (!built) continue;
    cursor.connect(built.input);
    cursor = built.output;
    if (built.automation) {
      state.effectNodes.set(fx.id, built);
      for (const [key, entry] of Object.entries(built.automation)) {
        state.automation.set(`effect.${fx.id}.${key}`, entry);
      }
    }
  }
  const output = ctx.createGain();
  cursor.connect(output);
  return { input, output };
}

function stereoMix(ctx, dryValue) {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const dry = ctx.createGain();
  dry.gain.value = 1 - dryValue;
  input.connect(dry);
  dry.connect(output);
  return { input, output, dry };
}

function buildEffect(ctx, fx, state, scope) {
  const p = fx.params || {};
  switch (fx.type) {
    case 'eq': {
      const input = ctx.createGain();
      const output = ctx.createGain();
      const low = ctx.createBiquadFilter();
      low.type = 'lowshelf';
      low.frequency.value = clampNumber(p.lowFreq, 30, 800, 120);
      low.gain.value = clampNumber(p.lowGain, -18, 18, 0);
      const mid = ctx.createBiquadFilter();
      mid.type = 'peaking';
      mid.frequency.value = clampNumber(p.midFreq, 120, 8000, 900);
      mid.gain.value = clampNumber(p.midGain, -18, 18, 0);
      mid.Q.value = clampNumber(p.midQ, 0.2, 12, 0.9);
      const high = ctx.createBiquadFilter();
      high.type = 'highshelf';
      high.frequency.value = clampNumber(p.highFreq, 2000, 16000, 7000);
      high.gain.value = clampNumber(p.highGain, -18, 18, 0);
      input.connect(low);
      low.connect(mid);
      mid.connect(high);
      high.connect(output);
      return {
        input, output,
        automation: {
          lowGain: { param: low.gain, min: -18, max: 18 },
          midGain: { param: mid.gain, min: -18, max: 18 },
          midFreq: { param: mid.frequency, min: 120, max: 8000 },
          highGain: { param: high.gain, min: -18, max: 18 },
        },
      };
    }
    case 'compressor': {
      const input = ctx.createGain();
      const shaper = ctx.createWaveShaper();
      shaper.curve = compressorCurve(p);
      const makeup = ctx.createGain();
      makeup.gain.value = dbToGain(clampNumber(p.makeup, 0, 24, 4));
      const output = ctx.createGain();
      input.connect(shaper);
      shaper.connect(makeup);
      makeup.connect(output);
      return { input, output, automation: { makeup: { param: makeup.gain, min: 1, max: dbToGain(24), map: dbToGain } } };
    }
    case 'limiter': {
      const input = ctx.createGain();
      const shaper = ctx.createWaveShaper();
      shaper.curve = limiterCurve(p);
      const output = ctx.createGain();
      input.connect(shaper);
      shaper.connect(output);
      return { input, output };
    }
    case 'gate': {
      const input = ctx.createGain();
      const shaper = ctx.createWaveShaper();
      shaper.curve = gateCurve(p);
      const output = ctx.createGain();
      input.connect(shaper);
      shaper.connect(output);
      return { input, output };
    }
    case 'distortion': {
      const mix = clampNumber(p.mix, 0, 1, 1);
      const base = stereoMix(ctx, mix);
      const shaper = ctx.createWaveShaper();
      shaper.curve = distortionCurve(p);
      const tone = ctx.createBiquadFilter();
      tone.type = 'lowpass';
      tone.frequency.value = clampNumber(p.tone, 400, 16000, 4200);
      const wet = ctx.createGain();
      wet.gain.value = mix;
      base.input.connect(shaper);
      shaper.connect(tone);
      tone.connect(wet);
      wet.connect(base.output);
      return { input: base.input, output: base.output, automation: { mix: { param: wet.gain, min: 0, max: 1 } } };
    }
    case 'delay': {
      const mix = clampNumber(p.mix, 0, 1, 0.28);
      const base = stereoMix(ctx, mix);
      const delay = ctx.createDelay(5);
      const bpm = Number(state.project.bpm) || 120;
      const time = p.sync ? clampNumber(p.timeBeats, 0.03, 4, 0.5) * (60 / bpm) : clampNumber(p.time, 0.01, 2, 0.375);
      delay.delayTime.value = Math.max(0.005, Math.min(4.5, time));
      const tone = ctx.createBiquadFilter();
      tone.type = 'lowpass';
      tone.frequency.value = clampNumber(p.tone, 300, 16000, 4200);
      const feedback = ctx.createGain();
      feedback.gain.value = clampNumber(p.feedback, 0, 0.92, 0.34);
      const wet = ctx.createGain();
      wet.gain.value = mix;
      base.input.connect(delay);
      delay.connect(tone);
      tone.connect(feedback);
      feedback.connect(delay);
      tone.connect(wet);
      wet.connect(base.output);
      return {
        input: base.input, output: base.output,
        automation: {
          feedback: { param: feedback.gain, min: 0, max: 0.92 },
          mix: { param: wet.gain, min: 0, max: 1 },
          tone: { param: tone.frequency, min: 300, max: 16000 },
        },
      };
    }
    case 'reverb': {
      const mix = clampNumber(p.mix, 0, 1, 0.32);
      const base = stereoMix(ctx, mix);
      const pre = ctx.createDelay(0.5);
      pre.delayTime.value = clampNumber(p.preDelay, 0, 0.2, 0.02);
      const size = clampNumber(p.size, 0.15, 2.5, 1);
      const decay = clampNumber(p.decay, 0.1, 0.92, 0.72);
      const damping = clampNumber(p.damping, 0, 1, 0.45);
      const sum = ctx.createGain();
      sum.gain.value = 1;
      const cross = ctx.createGain();
      cross.gain.value = -0.5 * decay;
      const lines = [0.0297, 0.0371, 0.0411, 0.0437];
      const delays = [];
      base.input.connect(pre);
      for (const baseTime of lines) {
        const line = ctx.createDelay(4);
        line.delayTime.value = Math.min(3.8, Math.max(0.005, baseTime * size));
        const damp = ctx.createBiquadFilter();
        damp.type = 'lowpass';
        damp.frequency.value = 400 + (1 - damping) * 12000;
        const self = ctx.createGain();
        self.gain.value = decay;
        pre.connect(line);
        line.connect(damp);
        damp.connect(self);
        self.connect(line);
        damp.connect(sum);
        delays.push({ line, damp, self });
      }
      // Householder feedback: each line feeds itself at `decay` and every line
      // receives -decay/2 of the summed tails. Eigenvalues stay inside the unit
      // circle for decay < 1, so unlike a naive cross-feedback loop this cannot
      // blow up when the user raises the decay.
      sum.connect(cross);
      for (const { line } of delays) cross.connect(line);
      const wet = ctx.createGain();
      wet.gain.value = mix;
      sum.connect(wet);
      wet.connect(base.output);
      return {
        input: base.input, output: base.output,
        automation: {
          mix: { param: wet.gain, min: 0, max: 1 },
          damping: { param: delays[0].damp.frequency, min: 400, max: 12400, map: (v) => 400 + (1 - Number(v)) * 12000 },
        },
      };
    }
    case 'chorus': {
      const mix = clampNumber(p.mix, 0, 1, 0.4);
      const base = stereoMix(ctx, mix);
      const items = [];
      const spread = clampNumber(p.spread, 0, 1, 0.6);
      for (let i = 0; i < 2; i += 1) {
        const delay = ctx.createDelay(0.08);
        delay.delayTime.value = 0.018 + i * 0.006;
        const lfo = ctx.createOscillator();
        lfo.type = 'sine';
        lfo.frequency.value = clampNumber(p.rate, 0.05, 8, 0.7) * (i ? 1.07 : 1);
        const depth = ctx.createGain();
        depth.gain.value = clampNumber(p.depth, 0, 1, 0.45) * 0.012;
        lfo.connect(depth);
        depth.connect(delay.delayTime);
        lfo.start(0);
        const pan = ctx.createStereoPanner();
        pan.pan.value = (i ? 1 : -1) * spread;
        const wet = ctx.createGain();
        wet.gain.value = mix * 0.6;
        base.input.connect(delay);
        delay.connect(pan);
        pan.connect(wet);
        wet.connect(base.output);
        items.push({ lfo, wet, pan });
      }
      return {
        input: base.input, output: base.output,
        automation: {
          mix: { param: items[0].wet.gain, min: 0, max: 0.6, map: (v) => Number(v) * 0.6 },
          rate: { param: items[0].lfo.frequency, min: 0.05, max: 8 },
          depth: { param: items[0].wet.gain, min: 0, max: 1 },
        },
      };
    }
    case 'phaser': {
      const mix = clampNumber(p.mix, 0, 1, 0.5);
      const base = stereoMix(ctx, mix);
      const lfo = ctx.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.value = clampNumber(p.rate, 0.05, 8, 0.35);
      const depth = ctx.createGain();
      depth.gain.value = clampNumber(p.depth, 0, 1, 0.6) * 900;
      lfo.connect(depth);
      lfo.start(0);
      let cursor = base.input;
      const filters = [];
      for (let i = 0; i < 4; i += 1) {
        const filter = ctx.createBiquadFilter();
        filter.type = 'allpass';
        filter.frequency.value = 320 + i * 280;
        filter.Q.value = 1.1;
        depth.connect(filter.frequency);
        cursor.connect(filter);
        cursor = filter;
        filters.push(filter);
      }
      const feedback = ctx.createGain();
      feedback.gain.value = clampNumber(p.feedback, 0, 0.9, 0.25);
      const wet = ctx.createGain();
      wet.gain.value = mix;
      cursor.connect(feedback);
      feedback.connect(filters[0]);
      cursor.connect(wet);
      wet.connect(base.output);
      return {
        input: base.input, output: base.output,
        automation: {
          mix: { param: wet.gain, min: 0, max: 1 },
          rate: { param: lfo.frequency, min: 0.05, max: 8 },
          depth: { param: depth.gain, min: 0, max: 900 },
        },
      };
    }
    case 'flanger': {
      const mix = clampNumber(p.mix, 0, 1, 0.5);
      const base = stereoMix(ctx, mix);
      const delay = ctx.createDelay(0.05);
      delay.delayTime.value = 0.005;
      const lfo = ctx.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.value = clampNumber(p.rate, 0.05, 8, 0.22);
      const depth = ctx.createGain();
      depth.gain.value = clampNumber(p.depth, 0, 1, 0.55) * 0.004;
      lfo.connect(depth);
      depth.connect(delay.delayTime);
      lfo.start(0);
      const feedback = ctx.createGain();
      feedback.gain.value = clampNumber(p.feedback, 0, 0.9, 0.35);
      const wet = ctx.createGain();
      wet.gain.value = mix;
      base.input.connect(delay);
      delay.connect(wet);
      wet.connect(base.output);
      delay.connect(feedback);
      feedback.connect(delay);
      return {
        input: base.input, output: base.output,
        automation: {
          mix: { param: wet.gain, min: 0, max: 1 },
          rate: { param: lfo.frequency, min: 0.05, max: 8 },
          depth: { param: depth.gain, min: 0, max: 0.004 },
        },
      };
    }
    case 'lowpass':
    case 'highpass': {
      const input = ctx.createGain();
      const filter = ctx.createBiquadFilter();
      filter.type = fx.type;
      filter.frequency.value = clampNumber(p.freq, 20, 20000, fx.type === 'lowpass' ? 9000 : 90);
      filter.Q.value = clampNumber(p.q, 0.1, 18, 0.7);
      const output = ctx.createGain();
      input.connect(filter);
      filter.connect(output);
      return { input, output, automation: { freq: { param: filter.frequency, min: 20, max: 20000 } } };
    }
    case 'widener': {
      const input = ctx.createGain();
      const output = ctx.createGain();
      const split = ctx.createChannelSplitter(2);
      const merge = ctx.createChannelMerger(2);
      const midL = ctx.createGain();
      const midR = ctx.createGain();
      const sideL = ctx.createGain();
      const sideR = ctx.createGain();
      midL.gain.value = 0.5;
      midR.gain.value = 0.5;
      sideL.gain.value = 0.5;
      sideR.gain.value = -0.5;
      const mid = ctx.createGain();
      const side = ctx.createGain();
      const sideDelay = ctx.createDelay(0.05);
      sideDelay.delayTime.value = clampNumber(p.delay, 0, 0.03, 0.008);
      const width = ctx.createGain();
      width.gain.value = clampNumber(p.width, 0, 2, 1.3);
      const inv = ctx.createGain();
      inv.gain.value = -1;
      input.connect(split);
      split.connect(midL, 0);
      split.connect(sideL, 0);
      split.connect(midR, 1);
      split.connect(sideR, 1);
      midL.connect(mid);
      midR.connect(mid);
      sideL.connect(side);
      sideR.connect(side);
      side.connect(sideDelay);
      sideDelay.connect(width);
      mid.connect(merge, 0, 0);
      width.connect(merge, 0, 0);
      mid.connect(merge, 0, 1);
      width.connect(inv);
      inv.connect(merge, 0, 1);
      merge.connect(output);
      return { input, output, automation: { width: { param: width.gain, min: 0, max: 2 } } };
    }
    default:
      return null;
  }
}

function clampPercent(value, fallback = 0.5) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : fallback;
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

/* ------------------------------------------------------------------------- */
/* Instruments                                                               */
/* ------------------------------------------------------------------------- */

function noteEnd(when, duration) {
  return when + Math.max(0.02, duration);
}

function envelope(param, when, duration, env, peak = 1) {
  const attack = Math.max(0.0015, Number(env.attack) || 0.005);
  const decay = Math.max(0.004, Number(env.decay) || 0.3);
  const sustain = Math.min(1, Math.max(0, env.sustain ?? 0.7));
  const release = Math.max(0.012, Number(env.release) || 0.25);
  const off = noteEnd(when, duration);
  param.cancelScheduledValues?.(when);
  param.setValueAtTime(0, when);
  const attackEnd = when + attack;
  param.linearRampToValueAtTime(Math.max(peak, MIN_GAIN), attackEnd);
  const decayEnd = Math.min(off, attackEnd + decay);
  param.linearRampToValueAtTime(Math.max(MIN_GAIN, peak * sustain), decayEnd);
  if (off > decayEnd) param.setValueAtTime(Math.max(MIN_GAIN, peak * sustain), off);
  param.linearRampToValueAtTime(0, off + release);
  return off + release;
}

function connectOutput(ctx, filters, destination) {
  let node = filters[0];
  for (let i = 1; i < filters.length; i += 1) {
    node.connect(filters[i]);
    node = filters[i];
  }
  node.connect(destination);
}

function filterFor(ctx, params, pitch, velocity) {
  const filter = ctx.createBiquadFilter();
  filter.type = params.filter.type === 'highpass' ? 'highpass' : params.filter.type === 'bandpass' ? 'bandpass' : 'lowpass';
  const cutoff = Number(params.filter.cutoff) || 6000;
  const keyTrack = Number(params.filter.keyTrack) || 0;
  const tracked = cutoff * 2 ** (((pitch - 60) / 12) * keyTrack);
  filter.frequency.value = Math.max(40, Math.min(20000, tracked));
  filter.Q.value = Math.max(0.1, Math.min(24, Number(params.filter.resonance) || 0.7));
  return { filter, cutoff: tracked, velocity };
}

function filterEnvelope(filter, params, when, duration, startFreq) {
  const amount = Math.max(0, Number(params.filter.envAmount) || 0);
  if (amount <= 0) return;
  const decay = Math.max(0.02, Number(params.filter.decay) || 0.25);
  const end = Math.max(0.02, duration);
  const base = Math.max(40, startFreq);
  const peak = Math.min(20000, base * (1 + amount * 8));
  filter.frequency.cancelScheduledValues?.(when);
  filter.frequency.setValueAtTime(peak, when);
  filter.frequency.exponentialRampToValueAtTime(base, when + Math.min(decay, end));
}

function addVibrato(ctx, params, oscillators, when, duration) {
  const depth = Number(params.vibrato?.depth) || 0;
  if (depth <= 0 || !oscillators.length) return [];
  const lfo = ctx.createOscillator();
  lfo.type = 'sine';
  lfo.frequency.value = Math.max(0.05, Math.min(20, Number(params.vibrato.rate) || 5));
  const amount = ctx.createGain();
  amount.gain.value = depth * 100;
  lfo.connect(amount);
  for (const osc of oscillators) amount.connect(osc.detune);
  const start = when + Math.max(0, Number(params.vibrato.delay) || 0);
  amount.gain.setValueAtTime(0, when);
  amount.gain.linearRampToValueAtTime(depth * 100, Math.min(start + 0.5, when + Math.max(0.1, duration)));
  lfo.start(when);
  lfo.stop(noteEnd(when, duration) + 0.6);
  return [lfo];
}

function subtractiveVoice(ctx, params, pitch, when, duration, velocity, destination, opts = {}) {
  const freq = midiToHz(pitch);
  const out = ctx.createGain();
  const amp = ctx.createGain();
  const { filter } = filterFor(ctx, params, pitch, velocity);
  filter.connect(amp);
  amp.connect(out);
  out.connect(destination);
  const sources = [];
  const oscillators = [];
  const unison = Math.max(1, Math.min(4, Math.round(params.osc.unison) || 1));
  const spread = Number(params.osc.spread) || 0;
  const baseWave = ['sine', 'square', 'triangle', 'sawtooth'].includes(params.osc.wave) ? params.osc.wave : 'sawtooth';
  const octave = Number(params.osc.octave) || 0;
  for (let i = 0; i < unison; i += 1) {
    const osc = ctx.createOscillator();
    osc.type = baseWave;
    const detune = unison === 1 ? 0 : ((i / (unison - 1)) * 2 - 1) * spread;
    osc.frequency.value = freq * 2 ** octave;
    osc.detune.value = detune;
    const gain = ctx.createGain();
    gain.gain.value = 1 / Math.sqrt(unison);
    osc.connect(gain);
    gain.connect(filter);
    osc.start(when);
    oscillators.push(osc);
    sources.push(osc);
  }
  const sub = Number(params.osc.sub) || 0;
  if (sub > 0) {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = freq / 2;
    const gain = ctx.createGain();
    gain.gain.value = sub;
    osc.connect(gain);
    gain.connect(filter);
    osc.start(when);
    oscillators.push(osc);
    sources.push(osc);
  }
  const noise = Number(params.osc.noise) || 0;
  if (noise > 0) {
    const source = ctx.createBufferSource();
    source.buffer = opts.noise;
    const gain = ctx.createGain();
    gain.gain.value = noise * 0.5;
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = Math.min(12000, Math.max(200, freq * 2));
    band.Q.value = 0.8;
    source.connect(band);
    band.connect(gain);
    gain.connect(filter);
    source.start(when);
    source.stop(noteEnd(when, duration) + 0.1);
    sources.push(source);
  }
  sources.push(...addVibrato(ctx, params, oscillators, when, duration));
  filterEnvelope(filter, params, when, duration, filter.frequency.value);
  const end = envelope(amp.gain, when, duration, params.env, velocity ** 0.8);
  for (const source of sources) {
    try { source.stop?.(end + 0.05); } catch { /* already stopped */ }
  }
  return { gain: amp, sources, end };
}

function fmVoice(ctx, params, pitch, when, duration, velocity, destination, opts = {}) {
  const freq = midiToHz(pitch);
  const out = ctx.createGain();
  const amp = ctx.createGain();
  const { filter } = filterFor(ctx, params, pitch, velocity);
  filter.connect(amp);
  amp.connect(out);
  out.connect(destination);
  const carrier = ctx.createOscillator();
  carrier.type = 'sine';
  carrier.frequency.value = freq;
  const mod = ctx.createOscillator();
  mod.type = 'sine';
  const ratio = Math.max(0.1, Number(params.fm.ratio) || 2);
  mod.frequency.value = freq * ratio;
  const index = ctx.createGain();
  const peak = Math.max(0, Number(params.fm.index) || 2) * freq;
  const decay = Math.max(0.01, Number(params.fm.indexDecay) || 0.35);
  index.gain.setValueAtTime(peak * (0.3 + velocity * 0.7), when);
  index.gain.exponentialRampToValueAtTime(Math.max(1, peak * 0.001), when + decay);
  mod.connect(index);
  index.connect(carrier.frequency);
  carrier.connect(filter);
  mod.start(when);
  carrier.start(when);
  const sources = [carrier, mod];
  if (Number(params.fm.feedback) > 0) {
    const feedback = ctx.createGain();
    feedback.gain.value = Math.max(0, Math.min(1, Number(params.fm.feedback))) * freq * 0.3;
    mod.connect(feedback);
    feedback.connect(mod.frequency);
  }
  sources.push(...addVibrato(ctx, params, [carrier], when, duration));
  filterEnvelope(filter, params, when, duration, filter.frequency.value);
  const end = envelope(amp.gain, when, duration, params.env, velocity ** 0.8);
  for (const source of sources) {
    try { source.stop?.(end + 0.05); } catch { /* already stopped */ }
  }
  return { gain: amp, sources, end };
}

function pianoVoice(ctx, params, pitch, when, duration, velocity, destination, opts = {}) {
  const freq = midiToHz(pitch);
  const out = ctx.createGain();
  const amp = ctx.createGain();
  const damp = ctx.createBiquadFilter();
  damp.type = 'lowpass';
  damp.frequency.value = Math.min(18000, 900 + Number(params.piano.bright) * 12000 * (0.4 + velocity * 0.6));
  damp.Q.value = 0.5;
  damp.connect(amp);
  amp.connect(out);
  out.connect(destination);
  const sources = [];
  const partials = Math.max(1, Math.min(8, Math.round(params.piano.partials) || 6));
  const baseDecay = Math.max(0.2, Number(params.piano.decay) || 2.2);
  const detune = Number(params.piano.detune) || 0;
  for (let n = 1; n <= partials; n += 1) {
    const partialFreq = freq * n * (1 + 0.00042 * n * n + (n > 1 ? detune * 0.0008 : 0));
    if (partialFreq > 20000) break;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = partialFreq;
    const gain = ctx.createGain();
    const brightness = Number(params.piano.bright) || 0.6;
    const level = (1 / n ** 1.35) * (n === 1 ? 1 : 0.2 + brightness * 0.8) * (n > 4 ? velocity * 0.8 : 1);
    const decay = baseDecay / (1 + n * 0.42);
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(level * velocity * 0.34, when + 0.0025);
    gain.gain.exponentialRampToValueAtTime(Math.max(MIN_GAIN, level * velocity * 0.02), when + 0.03 + decay);
    osc.connect(gain);
    gain.connect(damp);
    osc.start(when);
    osc.stop(noteEnd(when, duration) + decay + 0.2);
    sources.push(osc);
  }
  const hammer = Number(params.piano.hammer) || 0;
  if (hammer > 0) {
    const source = ctx.createBufferSource();
    source.buffer = opts.noise;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(velocity * hammer * 0.5, when);
    gain.gain.exponentialRampToValueAtTime(MIN_GAIN, when + 0.06);
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 2400;
    band.Q.value = 0.9;
    source.connect(band);
    band.connect(gain);
    gain.connect(damp);
    source.start(when);
    source.stop(when + 0.08);
    sources.push(source);
  }
  const end = envelope(amp.gain, when, duration, params.env, velocity ** 0.7);
  for (const source of sources) {
    try { source.stop?.(end + 0.1); } catch { /* already stopped */ }
  }
  return { gain: amp, sources, end };
}

function pluckedVoice(ctx, params, pitch, when, duration, velocity, destination, opts = {}) {
  // Modal plucked string: a handful of inharmonic decaying partials plus a
  // pick transient. An earlier Karplus–Strong loop was removed because the
  // Node renderer's biquad gain could exceed unity inside the feedback path,
  // which made the loop self-oscillate. Modal synthesis is deterministic and
  // produces the same result in every renderer.
  const freq = midiToHz(pitch);
  const out = ctx.createGain();
  const amp = ctx.createGain();
  amp.connect(out);
  out.connect(destination);
  const { filter } = filterFor(ctx, params, pitch, velocity);
  filter.connect(amp);
  const sources = [];
  const partials = 10;
  const decaySeconds = Math.max(0.15, Number(params.ks.decay) || 3);
  const brightness = clampPercent(params.ks.brightness, 0.45);
  for (let n = 1; n <= partials; n += 1) {
    const partialFreq = freq * n * (1 + 0.0006 * n * n);
    if (partialFreq > 18000) break;
    const osc = ctx.createOscillator();
    osc.type = n === 1 ? 'triangle' : 'sine';
    osc.frequency.value = partialFreq;
    const gain = ctx.createGain();
    const level = (1 / n ** 1.2) * (0.5 + brightness * 0.8) * (n > 5 ? 0.3 + brightness * 0.7 : 1);
    const decay = decaySeconds / (1 + n * 0.42);
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(level * velocity * 0.85, when + 0.002);
    gain.gain.exponentialRampToValueAtTime(Math.max(MIN_GAIN, level * velocity * 0.002), when + 0.02 + decay);
    osc.connect(gain);
    gain.connect(filter);
    osc.start(when);
    osc.stop(noteEnd(when, duration) + 0.2 + decay);
    sources.push(osc);
  }
  const sub = Math.max(0, Number(params.ks.sub) || 0);
  if (sub > 0) {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = freq;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(sub * velocity * 0.4, when + 0.004);
    gain.gain.exponentialRampToValueAtTime(MIN_GAIN, when + Math.max(0.08, decaySeconds));
    osc.connect(gain);
    gain.connect(filter);
    osc.start(when);
    osc.stop(noteEnd(when, duration) + 0.2);
    sources.push(osc);
  }
  const pick = clampPercent(params.ks.pick, 0.3);
  if (pick > 0) {
    const burst = ctx.createBufferSource();
    burst.buffer = opts.noise;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(velocity * pick * 0.5, when);
    gain.gain.exponentialRampToValueAtTime(MIN_GAIN, when + 0.05);
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = Math.min(9000, freq * 3.2);
    band.Q.value = 0.8;
    burst.connect(band);
    band.connect(gain);
    gain.connect(filter);
    burst.start(when);
    burst.stop(when + 0.06);
    sources.push(burst);
  }
  filterEnvelope(filter, params, when, duration, filter.frequency.value);
  amp.gain.setValueAtTime(0, when);
  amp.gain.linearRampToValueAtTime(velocity ** 0.8, when + 0.004);
  const off = noteEnd(when, duration);
  amp.gain.setValueAtTime(velocity ** 0.8, off);
  amp.gain.linearRampToValueAtTime(0, off + 0.1);
  for (const source of sources) {
    try { source.stop?.(off + 0.14); } catch { /* already stopped */ }
  }
  return { gain: amp, sources, end: off + 0.14 };
}

function drumHit(ctx, params, pitch, when, velocity, destination, opts = {}) {
  const kit = params.drums || {};
  const tone = Number(kit.tone) || 0.5;
  const decay = Number(kit.decay) || 1;
  const snap = Number(kit.snap) || 0.5;
  const out = ctx.createGain();
  out.gain.value = velocity * 0.9;
  out.connect(destination);
  const sources = [];
  const noiseSource = (duration, type, frequency, q, gainValue, decayTime) => {
    const source = ctx.createBufferSource();
    source.buffer = opts.noise;
    const filter = ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.value = frequency;
    filter.Q.value = q;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(gainValue, when);
    gain.gain.exponentialRampToValueAtTime(MIN_GAIN, when + decayTime);
    source.connect(filter);
    filter.connect(gain);
    gain.connect(out);
    source.start(when);
    source.stop(when + duration);
    sources.push(source);
    return gain;
  };
  const oscillator = (type, from, to, duration, gainValue, pitchTime) => {
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(from, when);
    if (to !== from) osc.frequency.exponentialRampToValueAtTime(Math.max(20, to), when + pitchTime);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(gainValue, when);
    gain.gain.exponentialRampToValueAtTime(MIN_GAIN, when + duration);
    osc.connect(gain);
    gain.connect(out);
    osc.start(when);
    osc.stop(when + duration + 0.02);
    sources.push(osc);
    return gain;
  };
  const kickPitch = Number(kit.kickPitch) || 1;
  switch (pitch) {
    case 36:
      oscillator('sine', 150 * kickPitch, 44 * kickPitch, 0.36 * decay, 0.9, 0.09);
      noiseSource(0.03, 'lowpass', 1200, 0.7, 0.25 * snap, 0.02);
      break;
    case 38:
      noiseSource(0.28, 'highpass', 1400 + snap * 1400, 0.7, 0.6, 0.16 * decay);
      oscillator('sine', 185, 150, 0.14 * decay, 0.35 + tone * 0.3, 0.06);
      break;
    case 39:
      for (let i = 0; i < 3; i += 1) {
        const offset = i * 0.014;
        const gain = noiseSource(0.22, 'bandpass', 1300, 1.1, 0.42, 0.16);
        gain.gain.setValueAtTime(0.42, when + offset);
        gain.gain.exponentialRampToValueAtTime(MIN_GAIN, when + offset + 0.13);
      }
      break;
    case 42:
      noiseSource(0.09, 'highpass', 6500 + tone * 2500, 0.8, 0.42, 0.055 * (Number(kit.hatDecay) || 1));
      break;
    case 46:
      noiseSource(0.45, 'highpass', 6000, 0.7, 0.34, 0.34 * (Number(kit.hatDecay) || 1));
      break;
    case 37:
      oscillator('square', 1900, 1600, 0.035, 0.22, 0.02);
      noiseSource(0.05, 'bandpass', 2600, 2, 0.3, 0.035);
      break;
    case 41:
      oscillator('sine', 140, 72, 0.4 * decay, 0.55, 0.16);
      break;
    case 43:
      oscillator('sine', 210, 110, 0.33 * decay, 0.5, 0.13);
      break;
    case 45:
      oscillator('sine', 290, 150, 0.28 * decay, 0.45, 0.1);
      break;
    case 49:
      noiseSource(1.5, 'highpass', 3600, 0.6, 0.3, 1.1 * decay);
      break;
    case 70:
      noiseSource(0.12, 'bandpass', 6200 + tone * 1200, 1.6, 0.26, 0.09);
      break;
    default: {
      // Pitched percussion for MIDI files outside the GM drum map.
      const freq = midiToHz(pitch);
      oscillator('triangle', freq, freq, 0.22, 0.35, 0.02);
    }
  }
  return { gain: out, sources, end: when + 1.8 };
}

function samplerVoice(ctx, params, pitch, when, duration, velocity, destination, graph) {
  const sourceAsset = params.sampler?.assetId;
  if (!sourceAsset) return null;
  const buffer = assetBuffer(graph, sourceAsset, {
    pitch: (Number(params.sampler.pitch) || 0) + (pitch - 60),
    stretch: 1,
    reverse: !!params.sampler.reverse,
  });
  if (!buffer) return null;
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.loop = !!params.sampler.loop;
  const out = ctx.createGain();
  const amp = ctx.createGain();
  amp.connect(out);
  out.connect(destination);
  source.connect(amp);
  const start = Math.min(buffer.duration, Math.max(0, Number(params.sampler.start) || 0));
  const end = envelope(amp.gain, when, duration, params.env, velocity ** 0.8 * (Number(params.sampler.gain) || 1));
  source.start(when, start);
  source.stop(end + 0.05);
  return { gain: amp, sources: [source], end };
}

export function assetBuffer(graph, assetId, { pitch = 0, stretch = 1, reverse = false } = {}) {
  const key = `${assetId}|${pitch}|${stretch}|${reverse ? 1 : 0}`;
  if (graph.bufferCache.has(key)) return graph.bufferCache.get(key);
  const base = graph.assets.get(assetId);
  if (!base) return null;
  let buffer = base;
  if (reverse) buffer = reverseBuffer(graph.ctx, buffer);
  if (pitch || Math.abs(stretch - 1) > 1e-6) {
    const channels = [];
    for (let ch = 0; ch < buffer.numberOfChannels; ch += 1) channels.push(buffer.getChannelData(ch));
    const transformed = transformChannels(channels, { semitones: pitch, stretch });
    buffer = makeBuffer(graph.ctx, transformed, buffer.sampleRate);
  }
  graph.bufferCache.set(key, buffer);
  return buffer;
}


export function triggerNote(ctx, project, graph, { trackId, pitch, velocity = 0.8, duration = 0.5 }, when, opts = {}) {
  const track = trackById(project, trackId);
  if (!track || track.type === 'audio') return null;
  const instrument = instrumentById(project, track.instrumentId);
  if (!instrument) return null;
  const channel = graph.channels.get(trackId);
  if (!channel) return null;
  const destination = opts.destination || channel.instrumentInput;
  const params = instrument.params;
  const seconds = duration * secondsPerBeat(project);
  const common = { noise: graph.noise };
  let voice = null;
  switch (instrument.type) {
    case 'piano':
      voice = pianoVoice(ctx, params, pitch, when, seconds, velocity, destination, common);
      break;
    case 'epiano':
    case 'fm':
      voice = fmVoice(ctx, params, pitch, when, seconds, velocity, destination, common);
      break;
    case 'guitar':
    case 'bass':
      voice = pluckedVoice(ctx, params, pitch, when, seconds, velocity, destination, common);
      break;
    case 'drums':
      voice = drumHit(ctx, params, pitch, when, velocity, destination, common);
      break;
    case 'sampler':
      voice = samplerVoice(ctx, params, pitch, when, seconds, velocity, destination, graph);
      break;
    case 'strings':
    case 'pad':
    case 'synth':
    default:
      voice = subtractiveVoice(ctx, params, pitch, when, seconds, velocity, destination, common);
      break;
  }
  return voice;
}

export function triggerAudioClip(ctx, project, graph, event, when) {
  const assetId = event.assetId;
  const buffer = assetBuffer(graph, assetId, { pitch: event.pitch || 0, stretch: event.stretch || 1, reverse: false });
  if (!buffer) return null;
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  const gain = ctx.createGain();
  gain.gain.value = 1;
  source.connect(gain);
  gain.connect(graph.channels.get(event.trackId)?.instrumentInput || graph.masterIn);
  const spb = secondsPerBeat(project);
  const offset = Math.max(0, (Number(event.offset) || 0) + (Number(event.skip) || 0));
  if (offset >= buffer.duration) return null;
  const duration = Math.max(0.02, Number(event.duration) * spb);
  const fade = 0.006;
  gain.gain.setValueAtTime(0, when);
  gain.gain.linearRampToValueAtTime(1, when + fade);
  gain.gain.setValueAtTime(1, when + Math.max(fade, duration - fade));
  gain.gain.linearRampToValueAtTime(0, when + duration);
  source.start(when, offset);
  source.stop(when + duration + 0.02);
  return { gain, sources: [source], end: when + duration };
}

/* ------------------------------------------------------------------------- */
/* Scheduling                                                                */
/* ------------------------------------------------------------------------- */

function automationAt(project, target, beat) {
  const lane = automationFor(project, target);
  if (!lane) return null;
  return automationValue(lane.points, beat);
}

function setParam(param, value, time) {
  if (!param || value === null || !Number.isFinite(Number(value))) return;
  try {
    param.setValueAtTime(Number(value), Math.max(0, time));
  } catch {
    /* a param may reject values outside its range; the UI clamps them too */
  }
}

function rampParam(param, value, time) {
  if (!param || value === null || !Number.isFinite(Number(value))) return;
  try {
    param.linearRampToValueAtTime(Number(value), Math.max(0, time));
  } catch {
    /* ignore */
  }
}

/**
 * Apply automation lanes for a beat window. Both the live player and the
 * exporter call this with a different clock mapping.
 */
export function applyAutomation(project, graph, fromBeat, toBeat, timeAtBeat) {
  for (const lane of project.automation || []) {
    if (!lane.enabled || !lane.points.length) continue;
    const entry = graph.automation.get(lane.target);
    if (!entry) continue;
    const map = entry.map || ((v) => Number(v));
    const startValue = automationValue(lane.points, fromBeat);
    const startTime = timeAtBeat(fromBeat);
    if (startValue === null) continue;
    entry.param.cancelScheduledValues?.(Math.max(0, startTime));
    setParam(entry.param, map(startValue), startTime);
    for (const point of lane.points) {
      if (point.t <= fromBeat || point.t > toBeat) continue;
      rampParam(entry.param, map(point.value), timeAtBeat(point.t));
    }
    const endValue = automationValue(lane.points, toBeat);
    if (endValue !== null) rampParam(entry.param, map(endValue), timeAtBeat(toBeat));
  }
}

export function scheduleRange(ctx, project, graph, fromBeat, toBeat, timeAtBeat) {
  const events = eventsBetween(project, fromBeat, toBeat, { ignoreMix: !!graph.soloTrackId });
  const scheduled = [];
  for (const event of events) {
    const when = timeAtBeat(event.start);
    if (!Number.isFinite(when) || when < 0) continue;
    if (event.kind === 'note') {
      const voice = triggerNote(ctx, project, graph, {
        trackId: event.trackId,
        pitch: event.pitch,
        velocity: event.velocity,
        duration: event.duration,
      }, when);
      if (voice) scheduled.push(voice);
    } else if (event.kind === 'audio') {
      const voice = triggerAudioClip(ctx, project, graph, event, when);
      if (voice) scheduled.push(voice);
    }
  }
  applyAutomation(project, graph, fromBeat, toBeat, timeAtBeat);
  return scheduled;
}

/** Schedule the whole arrangement for an offline render. */
export function scheduleProject(ctx, project, graph, { fromBeat = 0, toBeat = projectEndBeat(project), timeAtBeat = (beat) => beat * secondsPerBeat(project) } = {}) {
  return scheduleRange(ctx, project, graph, fromBeat, toBeat, timeAtBeat);
}

export function metronomeClick(ctx, when, accent, destination) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'square';
  osc.frequency.value = accent ? 1760 : 1320;
  gain.gain.setValueAtTime(0.0001, when);
  gain.gain.linearRampToValueAtTime(accent ? 0.12 : 0.07, when + 0.002);
  gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.045);
  osc.connect(gain);
  gain.connect(destination || ctx.destination);
  osc.start(when);
  osc.stop(when + 0.06);
  return { sources: [osc], end: when + 0.06 };
}

export function renderLengthBeats(project) {
  return Math.max(1, projectEndBeat(project) + 2);
}

/** Build and schedule one complete offline render, returning the buffer. */
export async function renderProjectOffline(ctx, project, { assets, fromBeat = 0, toBeat = projectEndBeat(project), destination, soloTrackId = null } = {}) {
  const graph = createGraph(ctx, project, { assets, destination, soloTrackId });
  scheduleProject(ctx, project, graph, { fromBeat, toBeat });
  const rendered = ctx.startRendering ? await ctx.startRendering() : null;
  graph.cleanup();
  return rendered;
}
