/* Cascade Music Studio — shared project schema.
 *
 * The same JSON lives in the graphical editor, the MCP tools, the browser
 * renderer and the Node renderer. Every list item has a stable id because the
 * collaboration layer merges keyed arrays per item; notes, clips, tracks and
 * effects must never be identified by array position alone. */

import { defaultParams, instrumentParams, defaultPreset, PRESET_BY_ID } from './presets.mjs';
import { normalizeEffect, defaultEffectChain, EFFECT_BY_TYPE } from './effects.mjs';

export const PROJECT_VERSION = 1;
export const MAX_TRACKS = 64;
export const MAX_INSTRUMENTS = 64;
export const MAX_PATTERNS = 512;
export const MAX_CLIPS = 4096;
export const MAX_NOTES_PER_PATTERN = 20000;
export const MAX_EFFECTS = 12;
export const MAX_AUTOMATION = 256;
export const MAX_POINTS = 2048;
export const MAX_ASSETS = 512;

const clamp = (value, min, max) => Math.min(max, Math.max(min, Number.isFinite(Number(value)) ? Number(value) : min));
const clampInt = (value, min, max) => Math.round(clamp(value, min, max));

export function uid(prefix = 'id') {
  let random = '';
  try {
    if (globalThis.crypto?.randomUUID) return `${prefix}_${globalThis.crypto.randomUUID().slice(0, 8)}`;
    random = String(Math.random()).slice(2, 10);
  } catch {
    random = String(Math.random()).slice(2, 10);
  }
  return `${prefix}_${Date.now().toString(36)}${random}`;
}

export const TRACK_COLORS = ['#f97316', '#22d3ee', '#a78bfa', '#34d399', '#f472b6', '#fbbf24', '#60a5fa', '#fb7185', '#2dd4bf', '#c084fc'];

export function defaultInstrument(type = 'synth', presetId = null, overrides = {}) {
  const preset = presetId ? PRESET_BY_ID.get(presetId) : defaultPreset(type);
  const id = overrides.id || uid('ins');
  return {
    id,
    name: overrides.name || preset?.name || type,
    type: preset?.type || type,
    presetId: preset?.id || null,
    params: instrumentParams(preset?.type || type, preset?.id),
    ...overrides,
    id,
  };
}

export function defaultTrack(project, type = 'instrument', overrides = {}) {
  const id = overrides.id || uid('trk');
  const color = overrides.color || TRACK_COLORS[(project?.tracks?.length || 0) % TRACK_COLORS.length];
  return {
    id,
    name: overrides.name || (type === 'audio' ? 'Audio' : 'Track'),
    type: type === 'audio' ? 'audio' : 'instrument',
    instrumentId: overrides.instrumentId || null,
    color,
    height: clampInt(overrides.height || 58, 44, 180),
    armed: !!overrides.armed,
  };
}

export function defaultMixerChannel(overrides = {}) {
  return {
    gain: clamp(overrides.gain ?? 0.8, 0, 2),
    pan: clamp(overrides.pan ?? 0, -1, 1),
    mute: !!overrides.mute,
    solo: !!overrides.solo,
    sends: {
      reverb: clamp(overrides.sends?.reverb ?? 0.12, 0, 1),
      delay: clamp(overrides.sends?.delay ?? 0, 0, 1),
    },
    effects: (overrides.effects || []).map((fx, i) => normalizeEffect(fx, i)).filter(Boolean).slice(0, MAX_EFFECTS),
  };
}

export function defaultMixer(trackIds = []) {
  const channels = {};
  for (const id of trackIds) channels[id] = defaultMixerChannel();
  return {
    channels,
    returns: {
      reverb: { id: 'reverb', name: 'Reverb', gain: 0.8, effects: defaultEffectChain('reverb') },
      delay: { id: 'delay', name: 'Delay', gain: 0.7, effects: defaultEffectChain('delay') },
    },
    master: { volume: 0.85, effects: defaultEffectChain('master') },
  };
}

export function newProject(overrides = {}) {
  const project = {
    version: PROJECT_VERSION,
    name: overrides.name || 'Untitled song',
    bpm: overrides.bpm ?? 120,
    timeSignature: overrides.timeSignature || [4, 4],
    swing: overrides.swing ?? 0,
    loop: { enabled: false, start: 0, end: 8, ...(overrides.loop || {}) },
    instruments: overrides.instruments || [],
    tracks: overrides.tracks || [],
    patterns: overrides.patterns || [],
    clips: overrides.clips || [],
    mixer: overrides.mixer || null,
    automation: overrides.automation || [],
    assets: overrides.assets || [],
    settings: {
      grid: 0.25,
      snap: true,
      metronome: true,
      countInBars: 1,
      zoom: 1,
      patternView: 'piano',
      selectedTrackId: null,
      selectedPatternId: null,
      selectedClipId: null,
      selectedInstrumentId: null,
      ...(overrides.settings || {}),
    },
    createdAt: overrides.createdAt || new Date().toISOString(),
    updatedAt: overrides.updatedAt || new Date().toISOString(),
  };
  if (!project.instruments.length) {
    const presetIds = ['drums-808', 'bass-finger', 'piano-grand', 'synth-pluck'];
    const presetTypes = ['drums', 'bass', 'piano', 'synth'];
    const names = ['Drums', 'Bass', 'Keys', 'Lead'];
    presetIds.forEach((presetId, i) => {
      project.instruments.push(defaultInstrument(presetTypes[i], presetId, { id: `ins_${presetTypes[i]}` }));
    });
  }
  if (!project.tracks.length) {
    project.instruments.slice(0, 4).forEach((instrument, i) => {
      const id = `trk_${instrument.id.replace(/^ins_/, '')}`;
      project.tracks.push(defaultTrack(project, 'instrument', { id, name: instrument.name, instrumentId: instrument.id, color: TRACK_COLORS[i % TRACK_COLORS.length] }));
    });
  }
  if (!project.patterns.length) {
    project.tracks.forEach((track) => {
      project.patterns.push({
        id: `pat_${track.id.replace(/^trk_/, '')}`,
        trackId: track.id,
        name: `${track.name} 1`,
        length: 8,
        notes: [],
      });
    });
  }
  if (!project.mixer) project.mixer = defaultMixer(project.tracks.map((t) => t.id));
  return normalizeProject(project);
}

export function normalizeProject(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const project = {
    version: PROJECT_VERSION,
    name: String(raw.name || 'Untitled song').slice(0, 120),
    bpm: clamp(raw.bpm ?? 120, 20, 999),
    timeSignature: normalizeTimeSignature(raw.timeSignature),
    swing: clamp(raw.swing ?? 0, 0, 0.75),
    loop: normalizeLoop(raw.loop),
    settings: normalizeSettings(raw.settings),
    createdAt: raw.createdAt || new Date().toISOString(),
    updatedAt: raw.updatedAt || new Date().toISOString(),
  };

  // Assets first: instruments and clips refer to them.
  const assetIds = new Set();
  project.assets = (Array.isArray(raw.assets) ? raw.assets : []).slice(0, MAX_ASSETS)
    .map((asset) => normalizeAsset(asset, assetIds))
    .filter(Boolean);

  const instrumentIds = new Set();
  project.instruments = (Array.isArray(raw.instruments) ? raw.instruments : []).slice(0, MAX_INSTRUMENTS)
    .map((ins) => normalizeInstrument(ins, instrumentIds))
    .filter(Boolean);

  const trackIds = new Set();
  project.tracks = (Array.isArray(raw.tracks) ? raw.tracks : []).slice(0, MAX_TRACKS)
    .map((track, i) => normalizeTrack(track, i, trackIds, instrumentIds))
    .filter(Boolean);

  // A track without an instrument gets a real synthetic instrument so it can
  // make sound immediately; audio tracks stay sample-only.
  project.tracks.forEach((track) => {
    if (track.type === 'instrument' && !track.instrumentId) {
      const ins = defaultInstrument('synth', 'synth-fat-saw', { id: uid('ins'), name: track.name });
      project.instruments.push(ins);
      track.instrumentId = ins.id;
    }
  });

  project.mixer = normalizeMixer(raw.mixer, trackIds);

  const patternIds = new Set();
  project.patterns = (Array.isArray(raw.patterns) ? raw.patterns : []).slice(0, MAX_PATTERNS)
    .map((pattern) => normalizePattern(pattern, patternIds, trackIds))
    .filter(Boolean);

  const clipIds = new Set();
  project.clips = (Array.isArray(raw.clips) ? raw.clips : []).slice(0, MAX_CLIPS)
    .map((clip) => normalizeClip(clip, clipIds, trackIds, patternIds, assetIds))
    .filter(Boolean);

  const automationIds = new Set();
  project.automation = (Array.isArray(raw.automation) ? raw.automation : []).slice(0, MAX_AUTOMATION)
    .map((lane) => normalizeAutomation(lane, automationIds))
    .filter(Boolean);

  const settings = project.settings;
  if (settings.selectedTrackId && !trackIds.has(settings.selectedTrackId)) settings.selectedTrackId = project.tracks[0]?.id || null;
  if (!settings.selectedTrackId) settings.selectedTrackId = project.tracks[0]?.id || null;
  if (settings.selectedPatternId && !patternIds.has(settings.selectedPatternId)) settings.selectedPatternId = null;
  if (!settings.selectedPatternId) settings.selectedPatternId = project.patterns.find((p) => p.trackId === settings.selectedTrackId)?.id || project.patterns[0]?.id || null;
  if (settings.selectedInstrumentId && !instrumentIds.has(settings.selectedInstrumentId)) settings.selectedInstrumentId = null;
  if (!settings.selectedInstrumentId) {
    settings.selectedInstrumentId = project.tracks.find((t) => t.id === settings.selectedTrackId)?.instrumentId || project.instruments[0]?.id || null;
  }
  if (settings.selectedClipId && !clipIds.has(settings.selectedClipId)) settings.selectedClipId = null;

  return project;
}

function normalizeTimeSignature(value) {
  const num = clampInt(Array.isArray(value) ? value[0] : 4, 1, 16);
  const denRaw = clampInt(Array.isArray(value) ? value[1] : 4, 1, 16);
  const allowed = [1, 2, 4, 8, 16];
  return [num, allowed.includes(denRaw) ? denRaw : 4];
}

function normalizeLoop(loop) {
  const start = Math.max(0, Number(loop?.start) || 0);
  const end = Math.max(start + 1, Number(loop?.end) || 8);
  return { enabled: !!loop?.enabled, start, end };
}

function normalizeSettings(settings) {
  const raw = settings && typeof settings === 'object' ? settings : {};
  return {
    grid: clamp(raw.grid ?? 0.25, 0.0625, 4),
    key: String(raw.key || 'A').slice(0, 3),
    scale: String(raw.scale || 'minor').slice(0, 24),
    snap: raw.snap !== false,
    metronome: raw.metronome !== false,
    countInBars: clampInt(raw.countInBars ?? 1, 0, 4),
    zoom: clamp(raw.zoom ?? 1, 0.25, 8),
    patternView: ['piano', 'steps', 'mixer', 'effects'].includes(raw.patternView) ? raw.patternView : 'piano',
    selectedTrackId: raw.selectedTrackId ? String(raw.selectedTrackId) : null,
    selectedPatternId: raw.selectedPatternId ? String(raw.selectedPatternId) : null,
    selectedClipId: raw.selectedClipId ? String(raw.selectedClipId) : null,
    selectedInstrumentId: raw.selectedInstrumentId ? String(raw.selectedInstrumentId) : null,
  };
}

function normalizeAsset(asset, seen) {
  if (!asset || typeof asset !== 'object') return null;
  let id = String(asset.id || uid('asset')).slice(0, 64);
  while (seen.has(id)) id = uid('asset');
  seen.add(id);
  const fileId = asset.fileId ? String(asset.fileId).slice(0, 40) : null;
  const libraryId = asset.libraryId ? String(asset.libraryId).slice(0, 80) : null;
  if (!fileId && !libraryId) return null;
  return {
    id,
    fileId,
    libraryId,
    name: String(asset.name || 'Sample').slice(0, 200),
    duration: clamp(asset.duration ?? 0, 0, 3600),
    sampleRate: clampInt(asset.sampleRate || 44100, 8000, 192000),
    channels: clampInt(asset.channels || 1, 1, 8),
    license: asset.license ? String(asset.license).slice(0, 80) : null,
    attribution: asset.attribution ? String(asset.attribution).slice(0, 200) : null,
  };
}

function normalizeInstrument(ins, seen) {
  if (!ins || typeof ins !== 'object') return null;
  let id = String(ins.id || uid('ins')).slice(0, 64);
  while (seen.has(id)) id = uid('ins');
  seen.add(id);
  const preset = ins.presetId ? PRESET_BY_ID.get(String(ins.presetId)) : null;
  const type = preset?.type || (['piano', 'epiano', 'guitar', 'bass', 'drums', 'synth', 'fm', 'sampler', 'strings', 'pad'].includes(ins.type) ? ins.type : 'synth');
  const base = instrumentParams(type, preset?.id || null);
  return {
    id,
    name: String(ins.name || preset?.name || type).slice(0, 80),
    type,
    presetId: preset?.id || null,
    params: mergeDeep(base, ins.params),
  };
}

function normalizeTrack(track, index, seen, instrumentIds) {
  if (!track || typeof track !== 'object') return null;
  let id = String(track.id || uid('trk')).slice(0, 64);
  while (seen.has(id)) id = uid('trk');
  seen.add(id);
  const type = track.type === 'audio' ? 'audio' : 'instrument';
  const instrumentId = type === 'instrument' && instrumentIds.has(String(track.instrumentId || '')) ? String(track.instrumentId) : null;
  return {
    id,
    name: String(track.name || (type === 'audio' ? `Audio ${index + 1}` : `Track ${index + 1}`)).slice(0, 80),
    type,
    instrumentId,
    color: /^#[0-9a-f]{6}$/i.test(track.color || '') ? track.color : TRACK_COLORS[index % TRACK_COLORS.length],
    height: clampInt(track.height || 58, 44, 180),
    armed: !!track.armed,
  };
}

function normalizeMixer(mixer, trackIds) {
  const raw = mixer && typeof mixer === 'object' ? mixer : {};
  const channels = {};
  for (const id of trackIds) channels[id] = defaultMixerChannel(raw.channels?.[id] || {});
  const returns = {
    reverb: normalizeReturn(raw.returns?.reverb, 'reverb', 'Reverb'),
    delay: normalizeReturn(raw.returns?.delay, 'delay', 'Delay'),
  };
  return {
    channels,
    returns,
    master: {
      volume: clamp(raw.master?.volume ?? 0.85, 0, 2),
      effects: normalizeEffects(raw.master?.effects, 'master'),
    },
  };
}

function normalizeReturn(raw, id, name) {
  return {
    id,
    name,
    gain: clamp(raw?.gain ?? 0.8, 0, 2),
    effects: Array.isArray(raw?.effects) && raw.effects.length ? normalizeEffects(raw.effects, id) : defaultEffectChain(id),
  };
}

function normalizeEffects(effects, kind) {
  if (!Array.isArray(effects) || !effects.length) return defaultEffectChain(kind);
  return effects.map((fx, i) => normalizeEffect(fx, i)).filter(Boolean).slice(0, MAX_EFFECTS);
}

function normalizePattern(pattern, seen, trackIds) {
  if (!pattern || typeof pattern !== 'object') return null;
  let id = String(pattern.id || uid('pat')).slice(0, 64);
  while (seen.has(id)) id = uid('pat');
  seen.add(id);
  if (!trackIds.has(String(pattern.trackId || ''))) return null;
  const length = clamp(pattern.length ?? 8, 0.25, 4096);
  const noteIds = new Set();
  const notes = (Array.isArray(pattern.notes) ? pattern.notes : []).slice(0, MAX_NOTES_PER_PATTERN)
    .map((note) => normalizeNote(note, noteIds, length))
    .filter(Boolean)
    .sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  return {
    id,
    trackId: String(pattern.trackId),
    name: String(pattern.name || 'Pattern').slice(0, 80),
    length,
    notes,
  };
}

function normalizeNote(note, seen, length) {
  if (!note || typeof note !== 'object') return null;
  let id = String(note.id || uid('n')).slice(0, 48);
  while (seen.has(id)) id = uid('n');
  seen.add(id);
  const start = clamp(note.start ?? 0, 0, Math.max(0, length - 0.0625));
  const duration = clamp(note.duration ?? 0.5, 0.0625, Math.max(0.0625, length - start));
  return {
    id,
    pitch: clampInt(note.pitch ?? 60, 0, 127),
    start: Math.round(start * 10000) / 10000,
    duration: Math.round(duration * 10000) / 10000,
    velocity: clamp(note.velocity ?? 0.8, 0.02, 1),
  };
}

function normalizeClip(clip, seen, trackIds, patternIds, assetIds) {
  if (!clip || typeof clip !== 'object') return null;
  let id = String(clip.id || uid('clip')).slice(0, 64);
  while (seen.has(id)) id = uid('clip');
  seen.add(id);
  const trackId = String(clip.trackId || '');
  if (!trackIds.has(trackId)) return null;
  const patternId = patternIds.has(String(clip.patternId || '')) ? String(clip.patternId) : null;
  const assetId = assetIds.has(String(clip.assetId || '')) ? String(clip.assetId) : null;
  if (!patternId && !assetId) return null;
  const start = clamp(clip.start ?? 0, 0, 100000);
  return {
    id,
    trackId,
    patternId,
    assetId,
    start: Math.round(start * 10000) / 10000,
    length: clamp(clip.length ?? 8, 0.125, 4096),
    offset: clamp(clip.offset ?? 0, 0, 3600),
    pitch: clampInt(clip.pitch ?? 0, -24, 24),
    stretch: clamp(clip.stretch ?? 1, 0.25, 4),
    name: clip.name ? String(clip.name).slice(0, 80) : null,
  };
}

function normalizeAutomation(lane, seen) {
  if (!lane || typeof lane !== 'object') return null;
  let id = String(lane.id || uid('auto')).slice(0, 64);
  while (seen.has(id)) id = uid('auto');
  seen.add(id);
  const target = String(lane.target || '').slice(0, 160);
  if (!target) return null;
  const points = (Array.isArray(lane.points) ? lane.points : []).slice(0, MAX_POINTS)
    .map((point) => ({
      t: Math.max(0, Number(point?.t) || 0),
      value: Number(point?.value) || 0,
      curve: point?.curve === 'hold' ? 'hold' : 'linear',
    }))
    .sort((a, b) => a.t - b.t);
  return { id, target, enabled: lane.enabled !== false, points };
}

function mergeDeep(base, patch) {
  if (!patch || typeof patch !== 'object') return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object') {
      out[key] = { ...base[key], ...value };
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/* ------------------------------------------------------------------------- */
/* Queries and timeline expansion                                            */
/* ------------------------------------------------------------------------- */

export function secondsPerBeat(project) {
  return 60 / (Number(project?.bpm) || 120);
}

export function trackById(project, id) {
  return project.tracks.find((track) => track.id === id) || null;
}

export function instrumentById(project, id) {
  return project.instruments.find((ins) => ins.id === id) || null;
}

export function patternById(project, id) {
  return project.patterns.find((pattern) => pattern.id === id) || null;
}

export function clipById(project, id) {
  return project.clips.find((clip) => clip.id === id) || null;
}

export function assetById(project, id) {
  return project.assets.find((asset) => asset.id === id) || null;
}

export function patternsForTrack(project, trackId) {
  return project.patterns.filter((pattern) => pattern.trackId === trackId);
}

export function projectEndBeat(project) {
  let end = 0;
  for (const clip of project.clips) end = Math.max(end, clip.start + clip.length);
  if (!project.clips.length) {
    for (const pattern of project.patterns) end = Math.max(end, pattern.length);
  }
  return Math.max(4, Math.ceil(end));
}

export function hasSolo(project) {
  return Object.values(project.mixer.channels).some((channel) => channel.solo);
}

export function channelAudible(project, trackId, channels = project.mixer.channels) {
  const channel = channels[trackId];
  if (!channel || channel.mute) return false;
  if (hasSolo(project)) return !!channel.solo;
  return true;
}

function swungBeat(project, beat) {
  const swing = Number(project.swing) || 0;
  if (!swing) return beat;
  const step = 0.5;
  const index = Math.round(beat / step);
  if (Math.abs(index * step - beat) > 0.0001) return beat;
  return index % 2 === 1 ? beat + step * swing * 0.5 : beat;
}

/**
 * Return every playable event that starts in [fromBeat, toBeat). Pattern
 * clips repeat their pattern to fill the clip; notes crossing the window start
 * are shortened so a live seek can start mid-note.
 */
export function eventsBetween(project, fromBeat = 0, toBeat = Infinity, options = {}) {
  const events = [];
  const solo = hasSolo(project);
  const channelActive = (trackId) => {
    if (options.ignoreMix) return true;
    const ch = project.mixer.channels[trackId];
    if (!ch || ch.mute) return false;
    return solo ? !!ch.solo : true;
  };
  for (const clip of project.clips) {
    const track = trackById(project, clip.trackId);
    if (!track || !channelActive(clip.trackId)) continue;
    const clipEnd = clip.start + clip.length;
    if (clipEnd <= fromBeat || clip.start >= toBeat) continue;
    if (clip.patternId) {
      const pattern = patternById(project, clip.patternId);
      if (!pattern) continue;
      const pLen = Math.max(0.125, pattern.length);
      const instrumentId = track.instrumentId;
      if (!instrumentId) continue;
      for (let base = clip.start; base < clipEnd - 1e-6; base += pLen) {
        for (const note of pattern.notes) {
          if (note.start >= pLen) continue;
          const start = swungBeat(project, base + note.start);
          if (start >= clipEnd - 1e-6) continue;
          const duration = Math.min(note.duration, clipEnd - start);
          if (start + duration <= fromBeat || start >= toBeat) continue;
          const eventStart = Math.max(start, fromBeat);
          events.push({
            kind: 'note',
            trackId: clip.trackId,
            instrumentId,
            patternId: pattern.id,
            clipId: clip.id,
            noteId: note.id,
            pitch: note.pitch,
            start: eventStart,
            beat: start,
            duration: Math.max(0.02, start + duration - eventStart),
            velocity: note.velocity,
          });
        }
      }
    } else if (clip.assetId) {
      if (clip.start >= toBeat) continue;
      const eventStart = Math.max(clip.start, fromBeat);
      const eventEnd = Math.min(clip.start + clip.length, toBeat);
      if (eventEnd <= eventStart) continue;
      events.push({
        kind: 'audio',
        trackId: clip.trackId,
        clipId: clip.id,
        assetId: clip.assetId,
        start: eventStart,
        beat: clip.start,
        duration: Math.max(0.02, eventEnd - eventStart),
        fullDuration: clip.length,
        skip: Math.max(0, (eventStart - clip.start) * secondsPerBeat(project)),
        offset: clip.offset,
        pitch: clip.pitch,
        stretch: clip.stretch,
      });
    }
  }
  events.sort((a, b) => a.start - b.start);
  return events;
}

export function automationValue(points, beat) {
  if (!Array.isArray(points) || !points.length) return null;
  if (beat <= points[0].t) return points[0].value;
  const last = points[points.length - 1];
  if (beat >= last.t) return last.value;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    if (beat <= b.t) {
      if (a.curve === 'hold') return a.value;
      const span = b.t - a.t;
      if (span <= 0) return b.value;
      const t = (beat - a.t) / span;
      return a.value + (b.value - a.value) * t;
    }
  }
  return last.value;
}

export function automationFor(project, target) {
  return project.automation.find((lane) => lane.target === target && lane.enabled) || null;
}

/** Human-readable automation target list for the inspector. */
export function automationTargets(project) {
  const targets = [];
  for (const track of project.tracks) {
    targets.push({ target: `track.${track.id}.volume`, label: `${track.name} · volume`, min: 0, max: 2 });
    targets.push({ target: `track.${track.id}.pan`, label: `${track.name} · pan`, min: -1, max: 1 });
    targets.push({ target: `track.${track.id}.cutoff`, label: `${track.name} · tone cutoff`, min: 40, max: 20000 });
    const instrument = instrumentById(project, track.instrumentId);
    if (instrument) targets.push({ target: `instrument.${instrument.id}.volume`, label: `${instrument.name} · level`, min: 0, max: 2 });
    const channel = project.mixer.channels[track.id];
    for (const fx of channel?.effects || []) {
      for (const def of fxAutomationParams(fx)) {
        targets.push({ target: `effect.${fx.id}.${def.key}`, label: `${track.name} · ${fx.type} ${def.label}`, min: def.min, max: def.max });
      }
    }
  }
  for (const id of ['reverb', 'delay']) {
    const ret = project.mixer.returns[id];
    for (const fx of ret?.effects || []) {
      for (const def of fxAutomationParams(fx)) {
        targets.push({ target: `effect.${fx.id}.${def.key}`, label: `${ret.name} · ${fx.type} ${def.label}`, min: def.min, max: def.max });
      }
    }
  }
  for (const fx of project.mixer.master.effects || []) {
    for (const def of fxAutomationParams(fx)) {
      targets.push({ target: `effect.${fx.id}.${def.key}`, label: `Master · ${fx.type} ${def.label}`, min: def.min, max: def.max });
    }
  }
  targets.push({ target: 'master.volume', label: 'Master · volume', min: 0, max: 2 });
  return targets;
}

function fxAutomationParams(fx) {
  const definition = EFFECT_BY_TYPE.get(fx.type);
  if (!definition) return [];
  const automatable = new Set(definition.automate || []);
  return definition.params
    .filter((param) => automatable.has(param.key) && param.type !== 'boolean')
    .map((param) => ({ key: param.key, label: param.label, min: param.min, max: param.max }));
}

export function emptyPattern(project, trackId, length = 8, name = null) {
  const track = trackById(project, trackId);
  const count = patternsForTrack(project, trackId).length + 1;
  return {
    id: uid('pat'),
    trackId,
    name: name || `${track?.name || 'Pattern'} ${count}`,
    length: Math.max(1, length),
    notes: [],
  };
}
