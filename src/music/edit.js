/* Cascade Music Studio — MCP edit operations.
 *
 * Agents edit the same normalized project JSON as the graphical editor. Each
 * batch is validated, applied transactionally and saved with optimistic
 * version checks by the caller. Undo comes from the normal DocVersion history
 * and `music_undo`. */

import {
  normalizeProject, defaultInstrument, defaultTrack, defaultMixerChannel, uid,
  projectEndBeat, secondsPerBeat, MAX_AUTOMATION, MAX_POINTS,
} from '../../public/music/schema.mjs';
import { PRESET_BY_ID } from '../../public/music/presets.mjs';
import { normalizeEffect, effectDefaults } from '../../public/music/effects.mjs';
import {
  drumsForStyle, progressionChords, basslineForChords, arpForChords, melodyFromScale,
} from '../../public/music/theory.mjs';
import { libraryItem } from './library.js';

const clamp = (value, min, max) => Math.min(max, Math.max(min, Number(value) || 0));

function findTrack(project, id) {
  return project.tracks.find((track) => track.id === id) || null;
}
function findPattern(project, id) {
  return project.patterns.find((pattern) => pattern.id === id) || null;
}
function findClip(project, id) {
  return project.clips.find((clip) => clip.id === id) || null;
}

function ensureChannel(project, trackId) {
  if (!project.mixer.channels[trackId]) project.mixer.channels[trackId] = defaultMixerChannel();
  return project.mixer.channels[trackId];
}

function effectsTarget(project, target) {
  if (!target || target === 'master') return project.mixer.master.effects;
  if (target === 'return:reverb' || target === 'reverb') return project.mixer.returns.reverb.effects;
  if (target === 'return:delay' || target === 'delay') return project.mixer.returns.delay.effects;
  const channel = project.mixer.channels[target];
  return channel ? channel.effects : null;
}

function forEachEffect(project, fn) {
  fn(project.mixer.master.effects);
  fn(project.mixer.returns.reverb.effects);
  fn(project.mixer.returns.delay.effects);
  for (const channel of Object.values(project.mixer.channels)) fn(channel.effects);
}

function addTrack(project, spec = {}) {
  const preset = spec.presetId ? PRESET_BY_ID.get(String(spec.presetId)) : null;
  const type = preset?.type || spec.instrumentType || 'synth';
  const name = String(spec.name || preset?.name || 'Track').slice(0, 80);
  if (spec.type === 'audio') {
    const track = defaultTrack(project, 'audio', { id: uid('trk'), name });
    project.tracks.push(track);
    project.mixer.channels[track.id] = defaultMixerChannel();
    return { track, pattern: null, instrument: null };
  }
  const instrument = defaultInstrument(type, preset?.id || null, { id: uid('ins'), name: spec.instrumentName || name });
  const track = defaultTrack(project, 'instrument', { id: uid('trk'), name, instrumentId: instrument.id, color: spec.color });
  project.instruments.push(instrument);
  project.tracks.push(track);
  project.mixer.channels[track.id] = defaultMixerChannel({ sends: { reverb: spec.reverb ?? 0.12, delay: spec.delay ?? 0 } });
  const length = clamp(spec.patternLength ?? 8, 1, 256);
  const pattern = { id: uid('pat'), trackId: track.id, name: String(spec.patternName || `${name} 1`).slice(0, 80), length, notes: [] };
  project.patterns.push(pattern);
  if (spec.clip !== false) {
    project.clips.push({
      id: uid('clip'), trackId: track.id, patternId: pattern.id,
      start: Math.max(0, Number(spec.start) || 0), length,
      offset: 0, pitch: 0, stretch: 1,
    });
  }
  return { track, pattern, instrument };
}

function addNote(project, pattern, note) {
  const start = clamp(note.start, 0, Math.max(0, pattern.length - 0.0625));
  const duration = clamp(note.duration ?? 0.5, 0.0625, Math.max(0.0625, pattern.length - start));
  pattern.notes.push({
    id: uid('n'),
    pitch: clamp(Math.round(note.pitch ?? 60), 0, 127),
    start: Math.round(start * 10000) / 10000,
    duration: Math.round(duration * 10000) / 10000,
    velocity: clamp(note.velocity ?? 0.8, 0.02, 1),
  });
}

function applyOp(project, op, summary) {
  const type = String(op?.op || op?.type || '');
  switch (type) {
    case 'set_project': {
      const patch = op.patch || {};
      if (patch.name !== undefined) project.name = String(patch.name).slice(0, 120);
      if (patch.bpm !== undefined) project.bpm = clamp(patch.bpm, 20, 999);
      if (patch.swing !== undefined) project.swing = clamp(patch.swing, 0, 0.75);
      if (Array.isArray(patch.timeSignature)) project.timeSignature = [clamp(patch.timeSignature[0], 1, 16), clamp(patch.timeSignature[1], 1, 16)];
      if (patch.loop) project.loop = { ...project.loop, ...patch.loop };
      if (patch.master?.volume !== undefined) project.mixer.master.volume = clamp(patch.master.volume, 0, 2);
      if (patch.key) project.settings.key = String(patch.key).slice(0, 3);
      if (patch.scale) project.settings.scale = String(patch.scale).slice(0, 24);
      if (patch.grid) project.settings.grid = clamp(patch.grid, 0.0625, 4);
      summary.ops += 1;
      return;
    }
    case 'add_track': {
      const added = addTrack(project, op);
      summary.tracks += 1;
      summary.ops += 1;
      summary.added = { ...(summary.added || {}), trackId: added.track.id, patternId: added.pattern?.id || null, instrumentId: added.instrument?.id || null };
      return;
    }
    case 'update_track': {
      const track = findTrack(project, op.trackId);
      if (!track) throw new Error(`track not found: ${op.trackId}`);
      if (op.name !== undefined) track.name = String(op.name).slice(0, 80);
      if (op.color !== undefined && /^#[0-9a-f]{6}$/i.test(op.color)) track.color = op.color;
      if (op.armed !== undefined) track.armed = !!op.armed;
      if (op.instrumentId !== undefined) {
        if (!project.instruments.some((ins) => ins.id === op.instrumentId)) throw new Error(`instrument not found: ${op.instrumentId}`);
        track.instrumentId = op.instrumentId;
      }
      summary.tracks += 1;
      summary.ops += 1;
      return;
    }
    case 'remove_track': {
      const track = findTrack(project, op.trackId);
      if (!track) throw new Error(`track not found: ${op.trackId}`);
      project.tracks = project.tracks.filter((item) => item.id !== track.id);
      project.patterns = project.patterns.filter((pattern) => pattern.trackId !== track.id);
      project.clips = project.clips.filter((clip) => clip.trackId !== track.id);
      delete project.mixer.channels[track.id];
      summary.ops += 1;
      return;
    }
    case 'set_instrument': {
      const track = findTrack(project, op.trackId);
      if (!track) throw new Error(`track not found: ${op.trackId}`);
      let instrument = project.instruments.find((ins) => ins.id === track.instrumentId);
      const preset = op.presetId ? PRESET_BY_ID.get(String(op.presetId)) : null;
      if (preset && preset.type !== undefined) {
        if (!instrument) {
          instrument = defaultInstrument(preset.type, preset.id, { id: uid('ins') });
          project.instruments.push(instrument);
          track.instrumentId = instrument.id;
        } else {
          instrument.type = preset.type;
          instrument.presetId = preset.id;
          instrument.name = preset.name;
          instrument.params = defaultInstrument(preset.type, preset.id).params;
        }
      }
      if (!instrument) throw new Error('instrument not found');
      if (op.name) instrument.name = String(op.name).slice(0, 80);
      if (op.params && typeof op.params === 'object') {
        for (const [key, value] of Object.entries(op.params)) {
          if (value && typeof value === 'object' && !Array.isArray(value)) instrument.params[key] = { ...(instrument.params[key] || {}), ...value };
          else instrument.params[key] = value;
        }
      }
      summary.ops += 1;
      summary.instrumentId = instrument.id;
      return;
    }
    case 'add_pattern': {
      const track = findTrack(project, op.trackId);
      if (!track) throw new Error(`track not found: ${op.trackId}`);
      const pattern = {
        id: uid('pat'),
        trackId: track.id,
        name: String(op.name || `${track.name} ${project.patterns.filter((item) => item.trackId === track.id).length + 1}`).slice(0, 80),
        length: clamp(op.length ?? 8, 1, 4096),
        notes: [],
      };
      project.patterns.push(pattern);
      summary.patterns += 1;
      summary.ops += 1;
      summary.added = { ...(summary.added || {}), patternId: pattern.id };
      return;
    }
    case 'update_pattern': {
      const pattern = findPattern(project, op.patternId);
      if (!pattern) throw new Error(`pattern not found: ${op.patternId}`);
      if (op.name !== undefined) pattern.name = String(op.name).slice(0, 80);
      if (op.length !== undefined) pattern.length = clamp(op.length, 1, 4096);
      for (const note of pattern.notes) {
        if (note.start > pattern.length) note.start = Math.max(0, pattern.length - 0.0625);
        note.duration = Math.min(note.duration, pattern.length - note.start);
      }
      summary.ops += 1;
      return;
    }
    case 'remove_pattern': {
      const pattern = findPattern(project, op.patternId);
      if (!pattern) throw new Error(`pattern not found: ${op.patternId}`);
      project.patterns = project.patterns.filter((item) => item.id !== pattern.id);
      project.clips = project.clips.filter((clip) => clip.patternId !== pattern.id);
      summary.ops += 1;
      return;
    }
    case 'add_note': {
      let pattern = op.patternId ? findPattern(project, op.patternId) : null;
      if (!pattern) {
        const track = findTrack(project, op.trackId);
        if (!track) throw new Error('patternId or trackId is required');
        pattern = project.patterns.find((item) => item.trackId === track.id);
        if (!pattern) {
          pattern = { id: uid('pat'), trackId: track.id, name: `${track.name} 1`, length: 8, notes: [] };
          project.patterns.push(pattern);
        }
      }
      addNote(project, pattern, op);
      summary.notes += 1;
      summary.ops += 1;
      return;
    }
    case 'add_notes': {
      const pattern = findPattern(project, op.patternId);
      if (!pattern) throw new Error(`pattern not found: ${op.patternId}`);
      if (!Array.isArray(op.notes)) throw new Error('notes must be an array');
      for (const note of op.notes.slice(0, 4096)) addNote(project, pattern, note);
      pattern.notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
      summary.notes += op.notes.length;
      summary.ops += 1;
      return;
    }
    case 'set_notes': {
      const pattern = findPattern(project, op.patternId);
      if (!pattern) throw new Error(`pattern not found: ${op.patternId}`);
      pattern.notes = [];
      for (const note of (op.notes || []).slice(0, 20000)) addNote(project, pattern, note);
      pattern.notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
      summary.notes += (op.notes || []).length;
      summary.ops += 1;
      return;
    }
    case 'update_note': {
      let found = null;
      for (const pattern of project.patterns) {
        const note = pattern.notes.find((item) => item.id === op.noteId);
        if (note) { found = { pattern, note }; break; }
      }
      if (!found) throw new Error(`note not found: ${op.noteId}`);
      const { pattern, note } = found;
      if (op.pitch !== undefined) note.pitch = clamp(Math.round(op.pitch), 0, 127);
      if (op.start !== undefined) note.start = clamp(op.start, 0, Math.max(0, pattern.length - 0.0625));
      if (op.duration !== undefined) note.duration = clamp(op.duration, 0.0625, Math.max(0.0625, pattern.length - note.start));
      if (op.velocity !== undefined) note.velocity = clamp(op.velocity, 0.02, 1);
      summary.ops += 1;
      return;
    }
    case 'remove_note': {
      let removed = false;
      for (const pattern of project.patterns) {
        const before = pattern.notes.length;
        pattern.notes = pattern.notes.filter((note) => note.id !== op.noteId);
        if (pattern.notes.length !== before) removed = true;
      }
      if (!removed) throw new Error(`note not found: ${op.noteId}`);
      summary.ops += 1;
      return;
    }
    case 'clear_notes': {
      const pattern = findPattern(project, op.patternId);
      if (!pattern) throw new Error(`pattern not found: ${op.patternId}`);
      pattern.notes = [];
      summary.ops += 1;
      return;
    }
    case 'add_clip': {
      const track = findTrack(project, op.trackId);
      if (!track) throw new Error(`track not found: ${op.trackId}`);
      const clip = {
        id: uid('clip'),
        trackId: track.id,
        patternId: op.patternId && findPattern(project, op.patternId) ? String(op.patternId) : null,
        assetId: op.assetId && project.assets.some((asset) => asset.id === op.assetId) ? String(op.assetId) : null,
        start: Math.max(0, Number(op.start) || 0),
        length: clamp(op.length ?? 8, 0.125, 4096),
        offset: clamp(op.offset ?? 0, 0, 3600),
        pitch: clamp(Math.round(op.pitch ?? 0), -24, 24),
        stretch: clamp(op.stretch ?? 1, 0.25, 4),
        name: op.name ? String(op.name).slice(0, 80) : null,
      };
      if (!clip.patternId && !clip.assetId) throw new Error('add_clip needs patternId or assetId');
      project.clips.push(clip);
      summary.clips += 1;
      summary.ops += 1;
      summary.added = { ...(summary.added || {}), clipId: clip.id };
      return;
    }
    case 'update_clip': {
      const clip = findClip(project, op.clipId);
      if (!clip) throw new Error(`clip not found: ${op.clipId}`);
      if (op.start !== undefined) clip.start = Math.max(0, Number(op.start) || 0);
      if (op.length !== undefined) clip.length = clamp(op.length, 0.125, 4096);
      if (op.offset !== undefined) clip.offset = clamp(op.offset, 0, 3600);
      if (op.pitch !== undefined) clip.pitch = clamp(Math.round(op.pitch), -24, 24);
      if (op.stretch !== undefined) clip.stretch = clamp(op.stretch, 0.25, 4);
      if (op.name !== undefined) clip.name = String(op.name).slice(0, 80);
      summary.ops += 1;
      return;
    }
    case 'remove_clip': {
      if (!findClip(project, op.clipId)) throw new Error(`clip not found: ${op.clipId}`);
      project.clips = project.clips.filter((clip) => clip.id !== op.clipId);
      summary.ops += 1;
      return;
    }
    case 'add_effect': {
      const list = effectsTarget(project, op.target);
      if (!list) throw new Error(`unknown effects target: ${op.target}`);
      list.push(normalizeEffect({ id: uid('fx'), type: op.effectType || op.effect, params: op.params || effectDefaults(op.effectType || op.effect) }));
      summary.effects += 1;
      summary.ops += 1;
      return;
    }
    case 'set_effect': {
      let found = null;
      forEachEffect(project, (fx) => {
        if (fx.id === op.effectId) found = fx;
      });
      if (!found) throw new Error(`effect not found: ${op.effectId}`);
      if (op.enabled !== undefined) found.enabled = !!op.enabled;
      if (op.params && typeof op.params === 'object') Object.assign(found.params, op.params);
      summary.ops += 1;
      return;
    }
    case 'remove_effect': {
      let removed = false;
      forEachEffect(project, (fx) => { if (fx.id === op.effectId) removed = true; });
      if (!removed) throw new Error(`effect not found: ${op.effectId}`);
      const prune = (list) => list.filter((fx) => fx.id !== op.effectId);
      project.mixer.master.effects = prune(project.mixer.master.effects);
      project.mixer.returns.reverb.effects = prune(project.mixer.returns.reverb.effects);
      project.mixer.returns.delay.effects = prune(project.mixer.returns.delay.effects);
      for (const channel of Object.values(project.mixer.channels)) channel.effects = prune(channel.effects);
      summary.ops += 1;
      return;
    }
    case 'set_mixer': {
      if (op.target === 'master') {
        if (op.gain !== undefined) project.mixer.master.volume = clamp(op.gain, 0, 2);
        summary.ops += 1;
        return;
      }
      if (op.target === 'return:reverb' || op.target === 'return:delay') {
        const id = op.target.split(':')[1];
        const ret = project.mixer.returns[id];
        if (op.gain !== undefined) ret.gain = clamp(op.gain, 0, 2);
        summary.ops += 1;
        return;
      }
      const track = findTrack(project, op.trackId || op.target);
      if (!track) throw new Error(`track not found: ${op.trackId || op.target}`);
      const channel = ensureChannel(project, track.id);
      if (op.gain !== undefined) channel.gain = clamp(op.gain, 0, 2);
      if (op.pan !== undefined) channel.pan = clamp(op.pan, -1, 1);
      if (op.mute !== undefined) channel.mute = !!op.mute;
      if (op.solo !== undefined) channel.solo = !!op.solo;
      if (op.sends && typeof op.sends === 'object') {
        channel.sends = channel.sends || {};
        for (const [id, value] of Object.entries(op.sends)) channel.sends[id] = clamp(value, 0, 1);
      }
      summary.ops += 1;
      return;
    }
    case 'add_automation':
    case 'set_automation': {
      const target = String(op.target || '').slice(0, 160);
      if (!target) throw new Error('automation target is required');
      if (!Array.isArray(op.points) || !op.points.length) throw new Error('points must be a non-empty array');
      if (project.automation.length >= MAX_AUTOMATION) throw new Error('automation lane limit reached');
      const points = op.points.slice(0, MAX_POINTS).map((point) => ({
        t: Math.max(0, Number(point.t ?? point.beat) || 0),
        value: Number(point.value) || 0,
        curve: point.curve === 'hold' ? 'hold' : 'linear',
      })).sort((a, b) => a.t - b.t);
      const existing = project.automation.find((lane) => lane.target === target);
      if (existing) {
        existing.points = points;
        existing.enabled = op.enabled !== false;
      } else {
        project.automation.push({ id: uid('auto'), target, enabled: op.enabled !== false, points });
      }
      summary.automation += 1;
      summary.ops += 1;
      return;
    }
    case 'remove_automation': {
      const before = project.automation.length;
      project.automation = project.automation.filter((lane) => lane.target !== op.target && lane.id !== op.target);
      if (project.automation.length === before) throw new Error(`automation not found: ${op.target}`);
      summary.ops += 1;
      return;
    }
    case 'add_asset': {
      let asset = null;
      if (op.libraryId) {
        const item = libraryItem(op.libraryId);
        if (!item) throw new Error(`library sample not found: ${op.libraryId}`);
        asset = {
          id: uid('asset'), libraryId: item.id, fileId: null, name: item.name,
          duration: item.duration, sampleRate: item.sampleRate, channels: item.channels,
          license: item.license, attribution: item.attribution,
        };
      } else if (op.fileId) {
        asset = {
          id: uid('asset'), libraryId: null, fileId: String(op.fileId),
          name: String(op.name || 'Sample').slice(0, 200), duration: clamp(op.duration ?? 0, 0, 3600),
          sampleRate: clamp(op.sampleRate ?? 44100, 8000, 192000), channels: clamp(op.channels ?? 1, 1, 8),
          license: op.license || null, attribution: op.attribution || null,
        };
      } else {
        throw new Error('add_asset needs libraryId or fileId');
      }
      project.assets.push(asset);
      summary.ops += 1;
      summary.added = { ...(summary.added || {}), assetId: asset.id };
      return;
    }
    case 'set_loop': {
      project.loop = {
        enabled: op.enabled !== undefined ? !!op.enabled : project.loop.enabled,
        start: clamp(op.start ?? project.loop.start, 0, 100000),
        end: clamp(op.end ?? project.loop.end, 1, 100000),
      };
      if (project.loop.end <= project.loop.start) project.loop.end = project.loop.start + 1;
      summary.ops += 1;
      return;
    }
    default:
      throw new Error(`unknown edit operation: ${type}`);
  }
}

export function applyMusicEdits(project, ops) {
  if (!Array.isArray(ops) || !ops.length) throw new Error('ops must be a non-empty array');
  if (ops.length > 200) throw new Error('at most 200 operations per call');
  const summary = { ops: 0, tracks: 0, patterns: 0, notes: 0, clips: 0, effects: 0, automation: 0 };
  for (const op of ops) applyOp(project, op, summary);
  const normalized = normalizeProject(project);
  return { project: normalized, summary };
}

/* ------------------------------------------------------------------------- */
/* Generators                                                                */
/* ------------------------------------------------------------------------- */

export function generateIntoProject(project, spec = {}) {
  const kind = String(spec.type || 'melody');
  const key = String(spec.key || project.settings.key || 'A');
  const scale = String(spec.scale || project.settings.scale || 'minor');
  const bars = clamp(spec.bars ?? 2, 1, 32);
  const beatsPerBar = project.timeSignature[0] || 4;
  const summary = { ops: 1, notes: 0, trackId: null, patternId: null, type: kind };

  const ensure = (trackId, fallbackPreset, matchTypes = []) => {
    let track = null;
    if (trackId) {
      track = findTrack(project, trackId);
      if (!track) throw new Error(`track not found: ${trackId}`);
    } else {
      track = spec.newTrack ? null : project.tracks.find((item) => {
        if (item.type !== 'instrument') return false;
        const instrument = project.instruments.find((ins) => ins.id === item.instrumentId);
        return instrument && matchTypes.includes(instrument.type);
      }) || null;
      if (!track) {
        const preset = PRESET_BY_ID.get(fallbackPreset);
        const added = addTrack(project, {
          presetId: fallbackPreset,
          instrumentType: preset?.type,
          name: spec.name || preset?.name || kind,
          patternLength: Math.max(bars * beatsPerBar, 4),
          clip: false,
        });
        track = added.track;
      }
    }
    let pattern = null;
    if (spec.patternId) {
      pattern = findPattern(project, spec.patternId);
      if (!pattern) throw new Error(`pattern not found: ${spec.patternId}`);
      if (pattern.trackId !== track.id) throw new Error('patternId belongs to a different track');
    } else {
      pattern = {
        id: uid('pat'),
        trackId: track.id,
        name: String(spec.patternName || `${track.name} ${kind}`).slice(0, 80),
        length: Math.max(bars * beatsPerBar, 4),
        notes: [],
      };
      project.patterns.push(pattern);
      if (spec.clip !== false) {
        project.clips.push({
          id: uid('clip'), trackId: track.id, patternId: pattern.id,
          start: Math.max(0, Number(spec.start) || 0), length: pattern.length,
          offset: 0, pitch: 0, stretch: 1,
        });
      }
    }
    return { track, pattern };
  };

  if (kind === 'drums' || kind === 'drum_pattern') {
    const drumsPreset = spec.presetId || 'drums-909';
    const { track, pattern } = ensure(spec.trackId, drumsPreset, ['drums']);
    if (track.type === 'instrument') {
      const instrument = project.instruments.find((ins) => ins.id === track.instrumentId);
      if (instrument && instrument.type !== 'drums') {
        instrument.type = 'drums';
        instrument.presetId = drumsPreset;
        instrument.params = defaultInstrument('drums', drumsPreset).params;
      }
    }
    pattern.length = bars * beatsPerBar;
    pattern.notes = drumsForStyle(spec.style || 'house', bars).map((note) => ({ id: uid('n'), pitch: note.pitch, start: note.start, duration: note.duration, velocity: note.velocity }));
    summary.notes = pattern.notes.length;
    summary.trackId = track.id;
    summary.patternId = pattern.id;
    return { project: normalizeProject(project), summary };
  }

  const chords = progressionChords(key, scale, spec.style || 'minorPop', Number(spec.octave) || 4, beatsPerBar);
  if (kind === 'chords' || kind === 'chord_progression') {
    const { track, pattern } = ensure(spec.trackId, spec.presetId || 'pad-warm', ['pad', 'epiano', 'piano', 'strings']);
    const notes = [];
    for (const chord of chords) {
      for (const pitch of chord.notes) {
        notes.push({ id: uid('n'), pitch, start: chord.start, duration: Math.max(0.25, beatsPerBar - 0.2), velocity: 0.55 });
      }
    }
    pattern.length = Math.max(pattern.length, chords.length * beatsPerBar);
    pattern.notes = notes;
    summary.notes = notes.length;
    summary.trackId = track.id;
    summary.patternId = pattern.id;
    return { project: normalizeProject(project), summary };
  }

  if (kind === 'bass' || kind === 'bassline') {
    const { track, pattern } = ensure(spec.trackId, spec.presetId || 'bass-finger', ['bass']);
    const notes = basslineForChords(chords, { style: spec.bassStyle || 'root', beatsPerBar }).map((note) => ({ id: uid('n'), ...note }));
    pattern.length = Math.max(pattern.length, chords.length * beatsPerBar);
    pattern.notes = notes;
    summary.notes = notes.length;
    summary.trackId = track.id;
    summary.patternId = pattern.id;
    return { project: normalizeProject(project), summary };
  }

  if (kind === 'arp' || kind === 'arpeggio' || kind === 'arpeggios') {
    const { track, pattern } = ensure(spec.trackId, spec.presetId || 'synth-pluck', ['synth', 'fm']);
    const notes = arpForChords(chords, { beatsPerBar, pattern: spec.arpPattern || 'up', rate: Number(spec.rate) || 0.5, octave: Number(spec.octaveOffset) || 0 }).map((note) => ({ id: uid('n'), ...note }));
    pattern.length = Math.max(pattern.length, chords.length * beatsPerBar);
    pattern.notes = notes;
    summary.notes = notes.length;
    summary.trackId = track.id;
    summary.patternId = pattern.id;
    return { project: normalizeProject(project), summary };
  }

  if (kind === 'melody') {
    const { track, pattern } = ensure(spec.trackId, spec.presetId || 'synth-warm-pulse', ['synth', 'fm', 'piano']);
    const notes = melodyFromScale(key, scale, bars * beatsPerBar / 4, { octave: Number(spec.octave) || 4, seed: Number(spec.seed) || 7, rhythm: spec.rhythm || 'eighths' })
      .map((note) => ({ id: uid('n'), ...note }));
    pattern.length = Math.max(pattern.length, bars * beatsPerBar);
    pattern.notes = notes;
    summary.notes = notes.length;
    summary.trackId = track.id;
    summary.patternId = pattern.id;
    return { project: normalizeProject(project), summary };
  }

  throw new Error(`unknown generator: ${kind}`);
}

export { projectEndBeat, secondsPerBeat };
