/* Cascade Music Studio — real-time player.
 *
 * Timing comes from AudioContext.currentTime, never from setInterval. A short
 * look-ahead loop schedules the next ~180 ms of events ahead of the audio
 * clock; if the main thread stalls the notes already scheduled keep playing
 * sample-accurately. Looping restarts the scheduling cursor at the loop start
 * while the context clock keeps running, so there is no drift between takes. */

import { createGraph, scheduleRange, triggerNote, metronomeClick } from './engine.mjs';
import { secondsPerBeat, projectEndBeat, hasSolo } from './schema.mjs';

const LOOKAHEAD = 0.18;

function structuralSignature(project) {
  // Levels, pans, mutes and sends are applied live by syncMixer(); only the
  // graph topology and effect settings require rebuilding the audio nodes.
  const effects = (list) => (list || []).map((fx) => [fx.id, fx.type, fx.enabled !== false, fx.params]);
  return JSON.stringify({
    bpm: project.bpm,
    instruments: project.instruments.map((ins) => [ins.id, ins.type, ins.presetId, ins.params]),
    tracks: project.tracks.map((track) => [track.id, track.type, track.instrumentId]),
    mixer: {
      channels: Object.fromEntries(Object.entries(project.mixer.channels).map(([id, channel]) => [id, effects(channel.effects)])),
      returns: Object.fromEntries(Object.entries(project.mixer.returns).map(([id, ret]) => [id, [ret.gain, effects(ret.effects)]])),
      master: effects(project.mixer.master.effects),
    },
    assets: project.assets.map((asset) => [asset.id, asset.fileId, asset.libraryId]),
  });
}

export class MusicPlayer {
  constructor({ project, projectId = null, shareToken = null, onState = () => {}, onPosition = () => {} } = {}) {
    this.project = project;
    this.projectId = projectId;
    this.shareToken = shareToken;
    this.onState = onState;
    this.onPosition = onPosition;
    this.ctx = null;
    this.graph = null;
    this.assets = new Map();
    this.assetBuffers = new Map();
    this.signature = '';
    this.playing = false;
    this.recording = false;
    this.metronome = !!project?.settings?.metronome;
    this.position = 0;
    this.anchorBeat = 0;
    this.anchorTime = 0;
    this.cursorBeat = 0;
    this.cursorTime = 0;
    this.lookahead = null;
    this.positionTimer = null;
    this.activeLive = new Map();
    this.analysers = new Map();
    this.masterAnalyser = null;
    this.meterNode = null;
    this.recordStream = null;
    this.recorder = null;
    this.recordChunks = [];
    this.recordStartedAt = 0;
    this.recordStartBeat = 0;
    this.recordTrackId = null;
    this.clipPeak = 0;
    this.scheduledVoices = [];
    this.needsRebuild = true;
    this.recordDone = null;
    this.routing = null;
  }

  async ensureContext() {
    if (!this.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx({ latencyHint: 'interactive' });
    }
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    return this.ctx;
  }

  setProject(project, { force = false } = {}) {
    this.project = project;
    this.metronome = !!project?.settings?.metronome;
    if (force || structuralSignature(project) !== this.signature) {
      this.needsRebuild = true;
    }
  }

  syncMixer() {
    if (!this.graph || !this.ctx) return;
    const project = this.project;
    const solo = hasSolo(project);
    const now = this.ctx.currentTime;
    const live = (param, value) => {
      if (!param) return;
      try {
        if (param.setTargetAtTime) param.setTargetAtTime(Number(value) || 0, now, 0.01);
        else param.value = Number(value) || 0;
      } catch {
        try { param.value = Number(value) || 0; } catch { /* ignore */ }
      }
    };
    for (const track of project.tracks) {
      const channel = this.graph.channels.get(track.id);
      const mix = project.mixer.channels[track.id];
      if (!channel || !mix) continue;
      const audible = !mix.mute && (!solo || mix.solo);
      live(channel.fader.gain, audible ? Number(mix.gain ?? 0.8) : 0);
      live(channel.pan.pan, Number(mix.pan) || 0);
      const instrument = project.instruments.find((ins) => ins.id === track.instrumentId);
      if (instrument) live(channel.instrumentInput.gain, instrument.params.level);
      for (const [sendId, send] of Object.entries(channel.sends || {})) {
        live(send.gain, Math.max(0, Number(mix.sends?.[sendId]) || 0));
      }
    }
    live(this.graph.masterOut.gain, Number(project.mixer.master.volume) || 0);
    for (const [id, ret] of Object.entries(this.graph.returns)) {
      const source = project.mixer.returns?.[id];
      if (source) live(ret.gain.gain, Number(source.gain) || 0);
    }
    this.signature = structuralSignature(project);
  }

  async restartAtCurrent() {
    const beat = this.playing ? this.currentBeat() : this.position;
    this.pause();
    this.needsRebuild = true;
    await this.play(beat);
  }

  async loadAssets() {
    if (!this.ctx) return this.assets;
    const pending = [];
    for (const asset of this.project.assets || []) {
      if (this.assetBuffers.has(asset.id)) {
        this.assets.set(asset.id, this.assetBuffers.get(asset.id));
        continue;
      }
      const url = asset.libraryId
        ? `/api/music/library/${encodeURIComponent(asset.libraryId)}`
        : this.shareToken
          ? `/s/${encodeURIComponent(this.shareToken)}/audio/${encodeURIComponent(asset.id)}`
          : `/api/music/projects/${encodeURIComponent(this.projectId)}/audio/${encodeURIComponent(asset.id)}`;
      pending.push((async () => {
        try {
          const response = await fetch(url, { credentials: 'same-origin' });
          if (!response.ok) return;
          const bytes = await response.arrayBuffer();
          const buffer = await this.ctx.decodeAudioData(bytes.slice(0));
          this.assetBuffers.set(asset.id, buffer);
          this.assets.set(asset.id, buffer);
        } catch {
          /* a missing sample should mute that clip, not stop the transport */
        }
      })());
    }
    await Promise.all(pending);
    return this.assets;
  }

  async rebuild() {
    await this.ensureContext();
    if (this.graph) this.graph.cleanup();
    this.signature = structuralSignature(this.project);
    this.assets = new Map();
    this.assetBuffers = new Map();
    await this.loadAssets();
    this.routing = null;
    this.graph = createGraph(this.ctx, this.project, { assets: this.assets });
    this.buildAnalysers();
    this.needsRebuild = false;
  }

  buildAnalysers() {
    this.analysers = new Map();
    if (!this.ctx || !this.graph) return;
    for (const [trackId, channel] of this.graph.channels) {
      const analyser = this.ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.4;
      channel.fader.connect(analyser);
      analyser.__data = new Float32Array(analyser.fftSize);
      this.analysers.set(trackId, analyser);
    }
    this.masterAnalyser = this.ctx.createAnalyser();
    this.masterAnalyser.fftSize = 512;
    this.masterAnalyser.smoothingTimeConstant = 0.5;
    this.masterAnalyser.__data = new Float32Array(this.masterAnalyser.fftSize);
    this.graph.masterOut.connect(this.masterAnalyser);
    if (this.ctx.audioWorklet && !this.meterNode) {
      this.ctx.audioWorklet.addModule('/public/music/meter-worklet.js').then(() => {
        try {
          this.meterNode = new AudioWorkletNode(this.ctx, 'cascade-meter', { channelCount: 2 });
          this.graph.masterOut.connect(this.meterNode);
          this.meterNode.port.onmessage = (event) => {
            if (event.data?.peak > 0.985) this.clipPeak = performance.now();
          };
        } catch { /* analyser fallback */ }
      }).catch(() => {});
    }
  }

  levelFor(trackId) {
    const analyser = this.analysers.get(trackId);
    if (!analyser) return 0;
    analyser.getFloatTimeDomainData(analyser.__data);
    let peak = 0;
    for (let i = 0; i < analyser.__data.length; i += 1) peak = Math.max(peak, Math.abs(analyser.__data[i]));
    return Math.min(1, peak);
  }

  masterLevel() {
    if (!this.masterAnalyser) return 0;
    const data = this.masterAnalyser.__data;
    this.masterAnalyser.getFloatTimeDomainData(data);
    let peak = 0;
    for (let i = 0; i < data.length; i += 1) peak = Math.max(peak, Math.abs(data[i]));
    return Math.min(1, peak);
  }

  clipsRecently() {
    return performance.now() - this.clipPeak < 1200;
  }

  spectrum() {
    if (!this.masterAnalyser) return new Uint8Array(64);
    const data = new Uint8Array(this.masterAnalyser.frequencyBinCount);
    this.masterAnalyser.getByteFrequencyData(data);
    return data;
  }

  get loopRange() {
    const loop = this.project.loop || {};
    if (!loop.enabled || Number(loop.end) <= Number(loop.start)) return null;
    return { start: Number(loop.start) || 0, end: Number(loop.end) || 0 };
  }

  currentBeat() {
    if (!this.playing || !this.ctx) return this.position;
    const spb = secondsPerBeat(this.project);
    const elapsed = Math.max(0, this.ctx.currentTime - this.anchorTime) * (1 / spb);
    let beat = this.anchorBeat + elapsed;
    const loop = this.loopRange;
    if (loop) {
      const length = loop.end - loop.start;
      if (length > 0) {
        const from = Math.max(loop.start, Math.min(loop.end, this.anchorBeat));
        beat = loop.start + (((from - loop.start + elapsed) % length) + length) % length;
      }
    }
    return beat;
  }

  reportPosition() {
    const beat = this.currentBeat();
    this.position = beat;
    this.onPosition(beat);
    if (this.playing && this.metronome) {
      // metronome clicks are scheduled ahead in tick(); nothing to do here
    }
  }

  async play(fromBeat = this.position) {
    await this.ensureContext();
    if (this.needsRebuild || !this.graph) await this.rebuild();
    const loop = this.loopRange;
    let startBeat = Math.max(0, Number(fromBeat) || 0);
    if (loop && (startBeat < loop.start || startBeat >= loop.end)) startBeat = loop.start;
    if (startBeat >= projectEndBeat(this.project) && !loop) startBeat = 0;
    this.stopScheduledVoices();
    this.playing = true;
    this.anchorBeat = startBeat;
    this.anchorTime = this.ctx.currentTime + 0.04;
    this.cursorBeat = startBeat;
    this.cursorTime = this.anchorTime;
    this.position = startBeat;
    this.onState({ playing: true, recording: this.recording });
    this.onLatency?.(this.ctx.baseLatency);
    clearInterval(this.lookahead);
    this.lookahead = setInterval(() => this.tick(), 25);
    if (!this.positionTimer) {
      this.positionTimer = setInterval(() => this.reportPosition(), 40);
    }
    this.tick();
  }

  pause() {
    if (!this.playing) return;
    this.position = this.currentBeat();
    this.playing = false;
    clearInterval(this.lookahead);
    this.lookahead = null;
    clearInterval(this.positionTimer);
    this.positionTimer = null;
    this.stopScheduledVoices();
    this.onState({ playing: false, recording: this.recording });
  }

  stop() {
    this.pause();
    this.position = this.loopRange?.start || 0;
    this.onPosition(this.position);
  }

  seek(beat) {
    const value = Math.max(0, Number(beat) || 0);
    if (this.playing) {
      this.pause();
      this.play(value).catch(() => {});
    } else {
      this.position = value;
      this.onPosition(value);
    }
  }

  tick() {
    if (!this.playing || !this.ctx || !this.graph) return;
    const spb = secondsPerBeat(this.project);
    const horizon = this.ctx.currentTime + LOOKAHEAD;
    const loop = this.loopRange;
    let guard = 0;
    while (this.cursorTime < horizon && guard < 24) {
      guard += 1;
      const available = (horizon - this.cursorTime) / spb;
      let endBeat = this.cursorBeat + available;
      if (loop && this.cursorBeat < loop.end && endBeat > loop.end) endBeat = loop.end;
      if (!loop) endBeat = Math.min(endBeat, projectEndBeat(this.project) + 0.001);
      if (endBeat <= this.cursorBeat + 1e-6) break;
      const from = this.cursorBeat;
      const to = endBeat;
      const whenAt = (beat) => this.cursorTime + (beat - from) * spb;
      const voices = scheduleRange(this.ctx, this.project, this.graph, from, to, whenAt);
      if (voices?.length) this.scheduledVoices.push(...voices);
      this.scheduleMetronome(from, to, whenAt);
      this.cursorTime += (to - from) * spb;
      this.cursorBeat = to;
      if (loop && this.cursorBeat >= loop.end - 1e-6) {
        this.cursorBeat = loop.start;
      }
      if (!loop && this.cursorBeat >= projectEndBeat(this.project)) {
        // Let the last notes ring, then stop at the end of the arrangement.
        setTimeout(() => { if (this.playing) this.stop(); }, Math.max(20, (this.cursorTime - this.ctx.currentTime) * 1000));
        break;
      }
    }
    // Bound the bookkeeping array; sources free themselves after they stop.
    if (this.scheduledVoices.length > 2000) this.scheduledVoices.splice(0, this.scheduledVoices.length - 1000);
  }

  scheduleMetronome(from, to, whenAt) {
    if (!this.metronome) return;
    const beatsPerBar = this.project.timeSignature[0] || 4;
    const first = Math.ceil(from - 1e-6);
    for (let beat = first; beat < to - 1e-6; beat += 1) {
      const accent = Math.round(beat) % beatsPerBar === 0;
      metronomeClick(this.ctx, Math.max(this.ctx.currentTime, whenAt(beat)), accent, this.graph.masterIn);
    }
  }

  stopScheduledVoices() {
    const now = this.ctx?.currentTime || 0;
    for (const voice of this.scheduledVoices) {
      try {
        voice.gain?.gain.cancelScheduledValues?.(now);
        voice.gain?.gain.setValueAtTime(0, now);
      } catch { /* ignore */ }
      for (const source of voice.sources || []) {
        try { source.stop?.(now + 0.02); } catch { /* already stopped */ }
      }
    }
    this.scheduledVoices = [];
  }

  setMetronome(on) {
    this.metronome = !!on;
  }

  async noteOn(trackId, pitch, velocity = 0.9) {
    await this.ensureContext();
    if (!this.graph || this.needsRebuild) await this.rebuild();
    this.noteOff(trackId, pitch);
    const voice = triggerNote(this.ctx, this.project, this.graph, { trackId, pitch, velocity, duration: 6 }, this.ctx.currentTime + 0.005);
    if (voice) this.activeLive.set(`${trackId}:${pitch}`, voice);
    return voice;
  }

  noteOff(trackId, pitch) {
    const key = `${trackId}:${pitch}`;
    const voice = this.activeLive.get(key);
    if (!voice) return;
    this.activeLive.delete(key);
    const now = this.ctx.currentTime;
    try {
      voice.gain.gain.cancelScheduledValues?.(now);
      voice.gain.gain.setValueAtTime(voice.gain.gain.value ?? 1, now);
      voice.gain.gain.linearRampToValueAtTime(0, now + 0.08);
    } catch { /* ignore */ }
    for (const source of voice.sources || []) {
      try { source.stop?.(now + 0.12); } catch { /* already stopped */ }
    }
  }

  async startRecording(trackId) {
    await this.ensureContext();
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    this.recordStream = stream;
    this.recordChunks = [];
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((type) => window.MediaRecorder?.isTypeSupported?.(type)) || '';
    this.recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    this.recorder.ondataavailable = (event) => { if (event.data?.size) this.recordChunks.push(event.data); };
    this.recordStartBeat = this.playing ? this.currentBeat() : this.position;
    this.recordTrackId = trackId || null;
    this.recordDone = new Promise((resolve) => {
      this.recorder.onstop = () => {
        const blob = new Blob(this.recordChunks, { type: this.recorder.mimeType || 'audio/webm' });
        stream.getTracks().forEach((track) => track.stop());
        this.recording = false;
        this.onState({ playing: this.playing, recording: false });
        resolve({ blob, startBeat: this.recordStartBeat, trackId: this.recordTrackId });
      };
    });
    this.recorder.start(250);
    this.recording = true;
    this.onState({ playing: this.playing, recording: true });
  }

  async stopRecording() {
    if (!this.recorder || this.recorder.state === 'inactive') return null;
    this.recorder.stop();
    return this.recordDone;
  }
}
