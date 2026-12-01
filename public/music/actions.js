/* Cascade Music Studio — project mutations used by the editor UI.
 *
 * Every action goes through env.mutate(), which pushes an undo snapshot,
 * schedules an autosave and tells the player whether the audio graph needs a
 * rebuild. Actions never touch the DOM. */

import {
  uid, defaultInstrument, defaultTrack, defaultMixerChannel, emptyPattern, secondsPerBeat,
} from './schema.mjs';
import { PRESET_BY_ID } from './presets.mjs';
import { effectDefinition, normalizeEffect, effectDefaults } from './effects.mjs';
import { drumsForStyle, progressionChords, melodyFromScale } from './theory.mjs';
import { importMidiIntoProject } from './midi.mjs';

const clamp = (value, min, max) => Math.min(max, Math.max(min, Number(value) || 0));

function nestedSet(target, path, value) {
  const parts = String(path).split('.');
  let cursor = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    if (!cursor[key] || typeof cursor[key] !== 'object') cursor[key] = {};
    cursor = cursor[key];
  }
  cursor[parts[parts.length - 1]] = value;
}

export function createActions(env) {
  const project = () => env.getProject();
  const state = () => env.getState();
  const editable = () => env.canEdit();
  const snap = () => Math.max(0.0625, Number(project().settings.grid) || 0.25);
  const playhead = () => env.getPlayhead();

  const findTrack = (id) => project().tracks.find((track) => track.id === id) || null;
  const findPattern = (id) => project().patterns.find((pattern) => pattern.id === id) || null;
  const findClip = (id) => project().clips.find((clip) => clip.id === id) || null;
  const findInstrument = (track) => project().instruments.find((ins) => ins.id === track?.instrumentId) || null;
  const currentPattern = () => {
    const s = state();
    return findPattern(s.selectedPatternId) || project().patterns.find((pattern) => pattern.trackId === s.selectedTrackId) || null;
  };
  const patternsFor = (trackId) => project().patterns.filter((pattern) => pattern.trackId === trackId);
  const ensureChannel = (trackId) => {
    const p = project();
    if (!p.mixer.channels[trackId]) p.mixer.channels[trackId] = defaultMixerChannel();
    return p.mixer.channels[trackId];
  };

  const addAssetRecord = (p, data) => {
    const asset = {
      id: uid('asset'),
      libraryId: data.libraryId || null,
      fileId: data.fileId || null,
      name: String(data.name || 'Sample').slice(0, 200),
      duration: Number(data.duration) || 0,
      sampleRate: Number(data.sampleRate) || 44100,
      channels: Number(data.channels) || 1,
      license: data.license || null,
      attribution: data.attribution || null,
    };
    p.assets.push(asset);
    return asset;
  };

  const addTrackWithInstrument = (presetId, options = {}) => {
    const p = project();
    const preset = presetId ? PRESET_BY_ID.get(presetId) : null;
    const type = preset?.type || 'synth';
    const instrument = defaultInstrument(type, preset?.id || null, { id: uid('ins') });
    const track = defaultTrack(p, 'instrument', {
      id: uid('trk'),
      name: options.name || preset?.name || instrument.name,
      instrumentId: instrument.id,
      color: options.color,
    });
    p.instruments.push(instrument);
    p.tracks.push(track);
    p.mixer.channels[track.id] = defaultMixerChannel({ sends: { reverb: options.reverb ?? 0.12, delay: options.delay ?? 0 } });
    const pattern = emptyPattern(p, track.id, options.patternLength || 8);
    p.patterns.push(pattern);
    let clipId = null;
    if (options.clip !== false) {
      const start = Math.max(0, Math.floor((options.start ?? playhead()) / snap()) * snap());
      const clip = { id: uid('clip'), trackId: track.id, patternId: pattern.id, start, length: pattern.length, offset: 0, pitch: 0, stretch: 1 };
      p.clips.push(clip);
      clipId = clip.id;
    }
    env.setState({ selectedTrackId: track.id, selectedPatternId: pattern.id, selectedClipId: clipId });
    return { track, instrument, pattern };
  };

  return {
    /* selection and modes ------------------------------------------------ */
    setTab(tab) {
      env.setState({ tab });
      env.refresh('tab');
    },
    setTool(tool) {
      env.setState({ tool });
      env.refresh('tab');
    },
    setBrowserTab(browserTab) {
      env.setState({ browserTab, search: '' });
      env.refresh('browser');
    },
    setSearch(search) {
      env.setState({ search });
      env.refresh('browser');
    },
    setGrid(grid) {
      env.mutate('Grid', () => { project().settings.grid = clamp(grid, 0.0625, 4); }, { render: 'tab' });
    },
    setScaleSetting(key, scale) {
      env.mutate('Key / scale', () => {
        project().settings.key = String(key || 'A').slice(0, 3);
        project().settings.scale = String(scale || 'minor').slice(0, 24);
      }, { render: 'tab' });
    },
    selectTrack(trackId) {
      const pattern = patternsFor(trackId)[0] || null;
      env.setState({ selectedTrackId: trackId, selectedPatternId: pattern?.id || null });
      project().settings.selectedTrackId = trackId;
      env.refresh('playlist');
      env.refresh('inspector');
      if (state().tab === 'steps' || state().tab === 'piano' || state().tab === 'channels') env.refresh('tab');
    },
    selectPattern(patternId) {
      const pattern = findPattern(patternId);
      if (!pattern) return;
      env.setState({ selectedPatternId: patternId, selectedTrackId: pattern.trackId, selectionNotes: [] });
      env.refresh('tab');
      env.refresh('inspector');
      env.refresh('playlist');
    },
    selectClip(clipId) {
      const clip = findClip(clipId);
      if (!clip) return;
      const pattern = clip.patternId ? findPattern(clip.patternId) : null;
      env.setState({
        selectedClipId: clipId,
        selectedTrackId: clip.trackId,
        selectedPatternId: pattern?.id || state().selectedPatternId,
        selectionNotes: [],
      });
      env.refresh('playlist');
      env.refresh('inspector');
    },
    selectNotes(ids) {
      env.setState({ selectionNotes: ids || [] });
      env.refresh('inspector');
    },
    setEffectsTarget(target) {
      env.setState({ effectsTarget: target });
    },
    openEffects(target, index = null) {
      env.setState({ effectsTarget: target, tab: 'effects', focusedEffect: index });
      env.refresh('tab');
    },

    /* project ------------------------------------------------------------ */
    setProjectName(name) {
      env.mutate('Rename project', () => { project().name = String(name || 'Untitled song').slice(0, 120); }, { render: 'inspector' });
    },
    setBpm(value) {
      env.mutate('Tempo', () => { project().bpm = clamp(value, 20, 999); }, { structural: true, restartDelay: 120 });
    },
    setSwing(value) {
      env.mutate('Swing', () => { project().swing = clamp(value, 0, 0.75); }, { render: 'inspector' });
    },
    setLoop(patch) {
      env.mutate('Loop range', () => {
        const loop = project().loop;
        const start = patch.start !== undefined ? Math.max(0, Number(patch.start) || 0) : loop.start;
        const end = patch.end !== undefined ? Math.max(start + 1, Number(patch.end) || start + 1) : loop.end;
        loop.start = start;
        loop.end = end;
        if (patch.enabled !== undefined) loop.enabled = !!patch.enabled;
      }, { render: 'all' });
    },
    setMasterVolume(value) {
      env.mutate('Master volume', () => { project().mixer.master.volume = clamp(value, 0, 2); }, { mixer: true, render: 'none' });
    },

    /* tracks and instruments ---------------------------------------------- */
    addInstrumentTrack(presetId) {
      env.mutate('Add instrument track', () => addTrackWithInstrument(presetId), { structural: true });
      env.toast('Track added');
    },
    addAudioTrack() {
      env.mutate('Add audio track', () => {
        const p = project();
        const track = defaultTrack(p, 'audio', { id: uid('trk'), name: `Audio ${p.tracks.filter((item) => item.type === 'audio').length + 1}` });
        p.tracks.push(track);
        p.mixer.channels[track.id] = defaultMixerChannel({ sends: { reverb: 0.08, delay: 0 } });
        env.setState({ selectedTrackId: track.id });
      }, { structural: true });
    },
    renameTrack(trackId, name) {
      env.mutate('Rename track', () => {
        const track = findTrack(trackId);
        if (track) track.name = String(name || track.name).slice(0, 80);
      }, { render: 'all' });
    },
    changeInstrument(trackId, presetId) {
      const preset = PRESET_BY_ID.get(presetId);
      if (!preset) return;
      env.mutate('Change instrument', () => {
        const track = findTrack(trackId);
        if (!track) return;
        let instrument = findInstrument(track);
        if (!instrument) {
          instrument = defaultInstrument(preset.type, preset.id, { id: uid('ins') });
          project().instruments.push(instrument);
          track.instrumentId = instrument.id;
        } else {
          instrument.type = preset.type;
          instrument.presetId = preset.id;
          instrument.name = preset.name;
          instrument.params = defaultInstrument(preset.type, preset.id, { id: instrument.id }).params;
        }
      }, { structural: true });
    },
    setInstrumentParam(trackId, path, value) {
      env.mutate('Instrument parameter', () => {
        const instrument = findInstrument(findTrack(trackId));
        if (instrument) nestedSet(instrument.params, path, value);
      }, { structural: true, render: 'none', restartDelay: 420 });
    },
    setSamplerAsset(trackId, assetId) {
      env.mutate('Sampler sample', () => {
        const instrument = findInstrument(findTrack(trackId));
        if (instrument) instrument.params.sampler.assetId = assetId || null;
      }, { structural: true, restartDelay: 1600 });
    },
    addPattern(trackId) {
      const id = trackId || state().selectedTrackId;
      if (!id) return;
      env.mutate('Add pattern', () => {
        const pattern = emptyPattern(project(), id, 8);
        project().patterns.push(pattern);
        env.setState({ selectedPatternId: pattern.id, selectedTrackId: id });
      }, { render: 'all' });
    },

    /* clips --------------------------------------------------------------- */
    createClip(trackId, beat) {
      env.mutate('Create clip', () => {
        const p = project();
        let pattern = patternsFor(trackId)[0] || null;
        if (!pattern) {
          pattern = emptyPattern(p, trackId, 4);
          p.patterns.push(pattern);
        }
        const start = Math.max(0, Math.floor((beat ?? playhead()) / snap()) * snap());
        const clip = { id: uid('clip'), trackId, patternId: pattern.id, start, length: pattern.length, offset: 0, pitch: 0, stretch: 1 };
        p.clips.push(clip);
        env.setState({ selectedClipId: clip.id, selectedTrackId: trackId, selectedPatternId: pattern.id });
      }, { render: 'all' });
    },
    addAudioClip(assetId) {
      const asset = project().assets.find((item) => item.id === assetId);
      if (!asset) return;
      env.mutate('Add audio clip', () => {
        const p = project();
        let track = p.tracks.find((item) => item.id === state().selectedTrackId && item.type === 'audio') || null;
        if (!track) {
          track = defaultTrack(p, 'audio', { id: uid('trk'), name: `Audio ${p.tracks.filter((item) => item.type === 'audio').length + 1}` });
          p.tracks.push(track);
          p.mixer.channels[track.id] = defaultMixerChannel({ sends: { reverb: 0.08, delay: 0 } });
        }
        const spb = secondsPerBeat(p);
        const length = Math.max(1, Math.min(256, Math.round(((asset.duration || 4) / spb) * 4) / 4));
        const start = Math.max(0, Math.floor(playhead() / snap()) * snap());
        const clip = { id: uid('clip'), trackId: track.id, patternId: null, assetId, start, length, offset: 0, pitch: 0, stretch: 1, name: asset.name };
        p.clips.push(clip);
        env.setState({ selectedClipId: clip.id, selectedTrackId: track.id, selectedPatternId: null });
      }, { render: 'all', structural: true });
    },
    updateClip(clipId, patch) {
      env.mutate('Edit clip', () => {
        const clip = findClip(clipId);
        if (!clip) return;
        if (patch.start !== undefined) clip.start = Math.max(0, Number(patch.start) || 0);
        if (patch.length !== undefined) clip.length = clamp(patch.length, 0.125, 4096);
        if (patch.offset !== undefined) clip.offset = clamp(patch.offset, 0, 3600);
        if (patch.pitch !== undefined) clip.pitch = clamp(Math.round(patch.pitch), -24, 24);
        if (patch.stretch !== undefined) clip.stretch = clamp(patch.stretch, 0.25, 4);
        if (patch.name !== undefined) clip.name = String(patch.name).slice(0, 80);
      }, { render: 'all' });
    },
    moveClip(clipId, start) {
      env.mutate('Move clip', () => {
        const clip = findClip(clipId);
        if (clip) clip.start = Math.max(0, Number(start) || 0);
      }, { render: 'playlist' });
    },
    resizeClip(clipId, length) {
      env.mutate('Resize clip', () => {
        const clip = findClip(clipId);
        if (clip) clip.length = clamp(length, 0.125, 4096);
      }, { render: 'playlist' });
    },
    deleteClip(clipId) {
      env.mutate('Delete clip', () => {
        const p = project();
        p.clips = p.clips.filter((clip) => clip.id !== clipId);
        env.setState({ selectedClipId: null });
      }, { render: 'all' });
    },
    duplicateClip(clipId) {
      const clip = findClip(clipId);
      if (!clip) return;
      env.mutate('Duplicate clip', () => {
        const copy = { ...clip, id: uid('clip'), start: clip.start + clip.length };
        project().clips.push(copy);
        env.setState({ selectedClipId: copy.id });
      }, { render: 'all' });
    },
    splitClip(clipId) {
      const clip = findClip(clipId);
      if (!clip) return;
      const at = playhead();
      if (at <= clip.start + 0.01 || at >= clip.start + clip.length - 0.01) {
        env.toast('Place the playhead inside the clip to split it', true);
        return;
      }
      env.mutate('Split clip', () => {
        const p = project();
        const firstLength = at - clip.start;
        const second = { ...clip, id: uid('clip'), start: at, length: clip.length - firstLength };
        if (clip.assetId) second.offset = Number(clip.offset || 0) + (firstLength * secondsPerBeat(p)) / Math.max(0.25, clip.stretch);
        clip.length = firstLength;
        p.clips.push(second);
        env.setState({ selectedClipId: second.id });
      }, { render: 'all' });
    },

    /* mixer ---------------------------------------------------------------- */
    toggleMute(trackId) {
      env.mutate('Mute', () => { ensureChannel(trackId).mute = !ensureChannel(trackId).mute; }, { mixer: true, render: 'tab' });
    },
    toggleSolo(trackId) {
      env.mutate('Solo', () => { ensureChannel(trackId).solo = !ensureChannel(trackId).solo; }, { mixer: true, render: 'tab' });
    },
    setChannelGain(trackId, value) {
      env.mutate('Channel volume', () => { ensureChannel(trackId).gain = clamp(value, 0, 2); }, { mixer: true, render: 'none' });
    },
    setChannelPan(trackId, value) {
      env.mutate('Channel pan', () => { ensureChannel(trackId).pan = clamp(value, -1, 1); }, { mixer: true, render: 'none' });
    },
    setSend(trackId, sendId, value) {
      env.mutate('Send level', () => {
        const channel = ensureChannel(trackId);
        channel.sends = channel.sends || {};
        channel.sends[sendId] = clamp(value, 0, 1);
      }, { mixer: true, render: 'none' });
    },
    setReturnGain(id, value) {
      env.mutate('Return level', () => {
        const ret = project().mixer.returns[id];
        if (ret) ret.gain = clamp(value, 0, 2);
      }, { mixer: true, render: 'none' });
    },

    /* effects --------------------------------------------------------------- */
    addEffect(type) {
      const definition = effectDefinition(type);
      if (!definition) return;
      const target = state().effectsTarget || state().selectedTrackId || 'master';
      env.mutate(`Add ${definition.name}`, () => {
        const list = effectsFor(project(), target);
        if (list) list.push(normalizeEffect({ id: uid('fx'), type, params: effectDefaults(type) }));
      }, { structural: true });
    },
    removeEffect(effectId) {
      env.mutate('Remove effect', () => {
        forEachEffectList(project(), (list) => {
          const index = list.findIndex((fx) => fx.id === effectId);
          if (index >= 0) list.splice(index, 1);
        });
      }, { structural: true });
    },
    toggleEffect(effectId, enabled) {
      env.mutate('Bypass effect', () => {
        forEachEffect(project(), (fx) => { if (fx.id === effectId) fx.enabled = !!enabled; });
      }, { structural: true });
    },
    moveEffect(effectId, direction) {
      env.mutate('Reorder effect', () => {
        forEachEffectList(project(), (list) => {
          const index = list.findIndex((fx) => fx.id === effectId);
          if (index < 0) return;
          const next = index + direction;
          if (next < 0 || next >= list.length) return;
          const [fx] = list.splice(index, 1);
          list.splice(next, 0, fx);
        });
      }, { structural: true });
    },
    setEffectParam(effectId, key, value) {
      env.mutate('Effect parameter', () => {
        forEachEffect(project(), (fx) => {
          if (fx.id !== effectId) return;
          const param = effectDefinition(fx.type)?.params.find((item) => item.key === key);
          if (!param) return;
          fx.params[key] = param.type === 'boolean' ? !!value : clamp(value, param.min, param.max);
        });
      }, { structural: true, render: 'none', restartDelay: 450 });
    },
    automateEffect(effectId, key) {
      let type = null;
      let current = null;
      forEachEffect(project(), (fx) => {
        if (fx.id !== effectId) return;
        type = fx.type;
        current = Number(fx.params?.[key]);
      });
      const param = effectDefinition(type)?.params.find((item) => item.key === key);
      if (!param) return;
      actionsAddAutomation(env, `effect.${effectId}.${key}`, Number.isFinite(current) ? current : Number(param.def), param.min, param.max);
    },
    automateTrack(trackId, property) {
      const ranges = { volume: [0, 2], pan: [-1, 1], cutoff: [40, 20000] };
      const [min, max] = ranges[property] || [0, 1];
      const initial = property === 'volume'
        ? (project().mixer.channels[trackId]?.gain ?? 0.8)
        : property === 'pan'
          ? (project().mixer.channels[trackId]?.pan ?? 0)
          : 8000;
      actionsAddAutomation(env, `track.${trackId}.${property}`, initial, min, max);
    },
    removeAutomation(id) {
      env.mutate('Remove automation', () => {
        project().automation = project().automation.filter((lane) => lane.id !== id);
      }, { render: 'all' });
    },
    selectAutomation(target) {
      env.setState({ automationFocus: target });
      env.refresh('inspector');
    },
    setAutomationPoints(laneId, points) {
      env.mutate('Automation points', () => {
        const lane = project().automation.find((item) => item.id === laneId);
        if (!lane) return;
        lane.points = (Array.isArray(points) ? points : [])
          .map((point) => ({ t: Math.max(0, Number(point.t) || 0), value: Number(point.value) || 0, curve: point.curve === 'hold' ? 'hold' : 'linear' }))
          .sort((a, b) => a.t - b.t);
      }, { render: 'inspector' });
    },
    addAutomationPoint(laneId) {
      env.mutate('Add automation point', () => {
        const lane = project().automation.find((item) => item.id === laneId);
        if (!lane) return;
        const t = Math.max(0, Math.round(playhead() * 100) / 100);
        if (lane.points.some((point) => Math.abs(point.t - t) < 0.01)) return;
        const previous = [...lane.points].reverse().find((point) => point.t <= t) || lane.points[0];
        lane.points.push({ t, value: previous ? previous.value : 0, curve: 'linear' });
        lane.points.sort((a, b) => a.t - b.t);
      }, { render: 'inspector' });
    },
    removeAutomationPoint(laneId, index) {
      env.mutate('Remove automation point', () => {
        const lane = project().automation.find((item) => item.id === laneId);
        if (!lane || lane.points.length <= 1) return;
        lane.points.splice(Math.max(0, Math.min(lane.points.length - 1, Number(index) || 0)), 1);
      }, { render: 'inspector' });
    },

    /* notes ---------------------------------------------------------------- */
    addNote(note) {
      const pattern = currentPattern();
      if (!pattern) return;
      env.mutate('Add note', () => {
        const id = uid('n');
        const start = Math.max(0, Math.min(pattern.length - 0.0625, Number(note.start) || 0));
        const duration = Math.max(0.0625, Math.min(Number(note.duration) || snap(), pattern.length - start));
        pattern.notes.push({ id, pitch: clamp(Math.round(note.pitch), 0, 127), start, duration, velocity: clamp(note.velocity ?? 0.8, 0.02, 1) });
        pattern.notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
        env.setState({ selectionNotes: [id] });
      }, { render: 'all' });
    },
    moveNotes(ids, deltaBeat, deltaPitch) {
      const pattern = currentPattern();
      if (!pattern) return;
      const set = new Set(ids);
      env.mutate('Move notes', () => {
        for (const note of pattern.notes) {
          if (!set.has(note.id)) continue;
          note.start = clamp(note.start + deltaBeat, 0, Math.max(0, pattern.length - note.duration));
          if (deltaPitch) note.pitch = clamp(Math.round(note.pitch + deltaPitch), 0, 127);
        }
        pattern.notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
      }, { render: 'all' });
    },
    resizeNotes(ids, deltaBeat) {
      const pattern = currentPattern();
      if (!pattern) return;
      const set = new Set(ids);
      env.mutate('Resize notes', () => {
        for (const note of pattern.notes) {
          if (!set.has(note.id)) continue;
          note.duration = clamp(note.duration + deltaBeat, 0.0625, pattern.length - note.start);
        }
      }, { render: 'all' });
    },
    setVelocity(ids, value) {
      const pattern = currentPattern();
      if (!pattern) return;
      const set = new Set(ids);
      env.mutate('Note velocity', () => {
        for (const note of pattern.notes) if (set.has(note.id)) note.velocity = clamp(value, 0.02, 1);
      }, { render: 'all' });
    },
    updateSelectedNotes(patch) {
      const pattern = currentPattern();
      if (!pattern) return;
      const set = new Set(state().selectionNotes);
      env.mutate('Edit notes', () => {
        for (const note of pattern.notes) {
          if (!set.has(note.id)) continue;
          if (patch.pitch !== undefined) note.pitch = clamp(Math.round(patch.pitch), 0, 127);
          if (patch.velocity !== undefined) note.velocity = clamp(patch.velocity, 0.02, 1);
          if (patch.start !== undefined) note.start = clamp(patch.start, 0, pattern.length - note.duration);
          if (patch.duration !== undefined) note.duration = clamp(patch.duration, 0.0625, pattern.length - note.start);
        }
      }, { render: 'all' });
    },
    deleteNote(id) {
      env.mutate('Delete note', () => {
        for (const pattern of project().patterns) pattern.notes = pattern.notes.filter((note) => note.id !== id);
        env.setState({ selectionNotes: state().selectionNotes.filter((noteId) => noteId !== id) });
      }, { render: 'all' });
    },
    deleteSelectedNotes() {
      const set = new Set(state().selectionNotes);
      if (!set.size) return;
      env.mutate('Delete notes', () => {
        for (const pattern of project().patterns) pattern.notes = pattern.notes.filter((note) => !set.has(note.id));
        env.setState({ selectionNotes: [] });
      }, { render: 'all' });
    },
    selectAllNotes() {
      const pattern = currentPattern();
      if (!pattern) return;
      env.setState({ selectionNotes: pattern.notes.map((note) => note.id) });
      env.refresh('inspector');
      env.refresh('tab');
    },
    quantizeSelected() {
      const pattern = currentPattern();
      if (!pattern) return;
      const set = new Set(state().selectionNotes);
      const targets = set.size ? pattern.notes.filter((note) => set.has(note.id)) : pattern.notes;
      if (!targets.length) return;
      const grid = snap();
      env.mutate('Quantize', () => {
        for (const note of targets) note.start = clamp(Math.round(note.start / grid) * grid, 0, pattern.length - note.duration);
        pattern.notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
      }, { render: 'all' });
      env.toast(`Quantized ${targets.length} note${targets.length === 1 ? '' : 's'} to ${grid}`);
    },
    transposeSelected(semitones) {
      const set = new Set(state().selectionNotes);
      if (!set.size) return;
      env.mutate('Transpose', () => {
        for (const pattern of project().patterns) {
          for (const note of pattern.notes) if (set.has(note.id)) note.pitch = clamp(Math.round(note.pitch + semitones), 0, 127);
        }
      }, { render: 'all' });
    },

    /* patterns and generators ---------------------------------------------- */
    duplicatePattern(patternId) {
      const source = patternId ? findPattern(patternId) : currentPattern();
      if (!source) {
        env.toast('Select a pattern first', true);
        return;
      }
      env.mutate('Duplicate pattern', () => {
        const p = project();
        const copy = {
          id: uid('pat'),
          trackId: source.trackId,
          name: `${source.name} copy`,
          length: source.length,
          notes: source.notes.map((note) => ({ ...note, id: uid('n') })),
        };
        p.patterns.push(copy);
        const lastClip = p.clips.filter((clip) => clip.patternId === source.id).sort((a, b) => (a.start + a.length) - (b.start + b.length))[0];
        const start = lastClip ? lastClip.start + lastClip.length : Math.max(0, Math.floor(playhead() / snap()) * snap());
        p.clips.push({ id: uid('clip'), trackId: copy.trackId, patternId: copy.id, start, length: copy.length, offset: 0, pitch: 0, stretch: 1 });
        env.setState({ selectedPatternId: copy.id, selectedTrackId: copy.trackId, selectionNotes: [] });
      }, { render: 'all' });
    },
    toggleDrumStep(patternId, pitch, beat, velocity = 0.9) {
      const pattern = findPattern(patternId);
      if (!pattern) return;
      const existing = pattern.notes.find((note) => note.pitch === pitch && Math.abs(note.start - beat) < 0.0625);
      env.mutate('Drum step', () => {
        if (existing) pattern.notes = pattern.notes.filter((note) => note.id !== existing.id);
        else {
          pattern.notes.push({ id: uid('n'), pitch, start: beat, duration: 0.2, velocity: clamp(velocity, 0.02, 1) });
          pattern.notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
        }
      }, { render: 'tab' });
    },
    generateDrums(style, bars = 1) {
      const pattern = currentPattern();
      if (!pattern) return;
      env.mutate('Generate drums', () => {
        pattern.notes = drumsForStyle(style, Math.max(1, Math.round(bars))).map((note) => ({ id: uid('n'), pitch: note.pitch, start: note.start, duration: note.duration, velocity: note.velocity }));
        pattern.length = Math.max(4, Math.round(bars) * 4);
        for (const clip of project().clips) if (clip.patternId === pattern.id) clip.length = Math.max(clip.length, pattern.length);
      }, { render: 'tab' });
      env.toast(`Generated ${style} drums`);
    },
    generateMelody() {
      const pattern = currentPattern();
      if (!pattern) return;
      const settings = project().settings;
      env.mutate('Generate melody', () => {
        const notes = melodyFromScale(settings.key || 'A', settings.scale || 'minor', 4, { octave: 4, seed: Math.floor(Math.random() * 1000), rhythm: 'eighths' });
        pattern.notes = notes.map((note) => ({ id: uid('n'), pitch: note.pitch, start: note.start, duration: note.duration, velocity: note.velocity }));
        pattern.length = 16;
        for (const clip of project().clips) if (clip.patternId === pattern.id) clip.length = 16;
      }, { render: 'all' });
      env.toast('Generated melody');
    },
    generateChords() {
      const settings = project().settings;
      env.mutate('Generate chord track', () => {
        const result = addTrackWithInstrument('pad-warm', { name: 'Chords', clip: true, patternLength: 16, start: 0 });
        const chords = progressionChords(settings.key || 'A', settings.scale || 'minor', 'minorPop', 4, 4);
        const notes = [];
        for (const chord of chords) {
          for (const pitch of chord.notes) notes.push({ id: uid('n'), pitch: pitch - 12, start: chord.start, duration: 3.8, velocity: 0.55 });
        }
        result.pattern.notes = notes;
      }, { structural: true });
      env.toast('Chord track generated');
    },
    addLibrarySample(item) {
      if (!item) return;
      env.mutate('Add sample track', () => {
        const p = project();
        const asset = addAssetRecord(p, {
          libraryId: item.id,
          name: item.name,
          duration: item.duration,
          sampleRate: item.sampleRate,
          license: item.license,
          attribution: item.attribution,
        });
        const result = addTrackWithInstrument('sampler-clean', { name: item.name, clip: true, patternLength: 4, start: playhead() });
        result.instrument.params.sampler.assetId = asset.id;
        result.pattern.notes = [{ id: uid('n'), pitch: 60, start: 0, duration: 4, velocity: 0.9 }];
      }, { structural: true, restartDelay: 1600 });
      env.toast(`Added ${item.name}`);
    },
    addSampleAsset(asset) {
      if (!asset?.fileId) return;
      env.mutate('Add uploaded sample', () => {
        const p = project();
        const record = addAssetRecord(p, {
          fileId: asset.fileId,
          name: asset.name,
          duration: asset.duration,
          sampleRate: asset.sampleRate,
          channels: asset.channels,
        });
        let track = p.tracks.find((item) => item.id === state().selectedTrackId && item.type === 'audio');
        if (!track) {
          track = defaultTrack(p, 'audio', { id: uid('trk'), name: 'Samples' });
          p.tracks.push(track);
          p.mixer.channels[track.id] = defaultMixerChannel({ sends: { reverb: 0.08, delay: 0 } });
        }
        const spb = secondsPerBeat(p);
        const length = Math.max(0.5, Math.min(256, Math.round(((record.duration || 4) / spb) * 4) / 4));
        const start = Math.max(0, Math.floor(playhead() / snap()) * snap());
        const clip = { id: uid('clip'), trackId: track.id, patternId: null, assetId: record.id, start, length, offset: 0, pitch: 0, stretch: 1, name: record.name };
        p.clips.push(clip);
        env.setState({ selectedTrackId: track.id, selectedClipId: clip.id, selectedPatternId: null });
      }, { structural: true, render: 'all', restartDelay: 1600 });
      env.toast(`Added ${asset.name || 'sample'}`);
    },
    async importMidi(file) {
      if (!file) return;
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        let summary;
        env.mutate('Import MIDI', () => { summary = importMidiIntoProject(project(), bytes, { mode: 'merge' }); }, { structural: true });
        env.refresh('all');
        env.toast(`Imported ${summary.tracks.length} MIDI track${summary.tracks.length === 1 ? '' : 's'}`);
      } catch (err) {
        env.toast(err.message || 'Could not read that MIDI file', true);
      }
    },
    addRecordedAudio({ fileId, duration, name, startBeat }) {
      env.mutate('Add recording', () => {
        const p = project();
        const asset = addAssetRecord(p, { fileId, name: name || 'Recording', duration, sampleRate: 48000, channels: 1 });
        let track = p.tracks.find((item) => item.id === state().selectedTrackId && item.type === 'audio');
        if (!track) track = p.tracks.find((item) => item.type === 'audio');
        if (!track) {
          track = defaultTrack(p, 'audio', { id: uid('trk'), name: 'Recordings' });
          p.tracks.push(track);
          p.mixer.channels[track.id] = defaultMixerChannel({ sends: { reverb: 0.08, delay: 0 } });
        }
        const spb = secondsPerBeat(p);
        const length = Math.max(0.5, Math.round(((duration || 4) / spb) * 4) / 4);
        const clip = { id: uid('clip'), trackId: track.id, patternId: null, assetId: asset.id, start: Math.max(0, Math.floor((startBeat || 0) / snap()) * snap()), length, offset: 0, pitch: 0, stretch: 1, name: asset.name };
        p.clips.push(clip);
        env.setState({ selectedTrackId: track.id, selectedClipId: clip.id, selectedPatternId: null });
      }, { structural: true, restartDelay: 1600 });
      env.refresh('all');
    },

    /* navigation ----------------------------------------------------------- */
    previewSample(url) { env.previewUrl(url); },
    previewAsset(assetId) { env.previewAsset(assetId); },
    duplicateSelection() {
      const ids = state().selectionNotes;
      if (ids.length) {
        const pattern = currentPattern();
        const set = new Set(ids);
        env.mutate('Duplicate notes', () => {
          for (const note of pattern.notes.filter((item) => set.has(item.id))) {
            pattern.notes.push({ ...note, id: uid('n'), start: Math.min(pattern.length - note.duration, note.start + note.duration) });
          }
        }, { render: 'all' });
        return;
      }
      const clipId = state().selectedClipId;
      if (clipId) return this.duplicateClip(clipId);
      env.toast('Select notes or a clip to duplicate');
    },
    deleteSelection() {
      if (state().selectionNotes.length) return this.deleteSelectedNotes();
      const clipId = state().selectedClipId;
      if (clipId) return this.deleteClip(clipId);
      env.toast('Select notes or a clip to delete');
    },
    addTrack() { return this.addInstrumentTrack('synth-fat-saw'); },
    zoom(direction) {
      env.mutate('Zoom', () => {
        project().settings.zoom = clamp((project().settings.zoom || 1) * (direction > 0 ? 1.25 : 0.8), 0.25, 8);
      }, { render: 'all' });
    },
  };
}

function actionsAddAutomation(env, target, initialValue, min, max) {
  env.mutate('Add automation', () => {
    const p = env.getProject();
    if (p.automation.some((lane) => lane.target === target)) {
      env.setState({ automationFocus: target });
      return;
    }
    const end = Math.max(4, Math.ceil(p.clips.reduce((maximum, clip) => Math.max(maximum, clip.start + clip.length), 0)) || 4);
    p.automation.push({
      id: uid('auto'),
      target,
      enabled: true,
      points: [
        { t: 0, value: clamp(initialValue, min, max), curve: 'linear' },
        { t: end, value: clamp(initialValue, min, max), curve: 'linear' },
      ],
    });
    env.setState({ automationFocus: target });
  }, { render: 'all' });
}

function effectsFor(project, target) {
  if (!target || target === 'master') return project.mixer.master.effects;
  if (target === 'return:reverb') return project.mixer.returns.reverb.effects;
  if (target === 'return:delay') return project.mixer.returns.delay.effects;
  const channel = project.mixer.channels[target];
  return channel ? channel.effects : null;
}

function forEachEffectList(project, fn) {
  fn(project.mixer.master.effects);
  fn(project.mixer.returns.reverb.effects);
  fn(project.mixer.returns.delay.effects);
  for (const channel of Object.values(project.mixer.channels)) fn(channel.effects);
}

function forEachEffect(project, fn) {
  forEachEffectList(project, (list) => list.forEach(fn));
}
