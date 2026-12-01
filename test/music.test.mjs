import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { INSTRUMENT_TYPES, PRESETS, DRUM_MAP } from '../public/music/presets.mjs';
import { EFFECT_TYPES, effectDefaults } from '../public/music/effects.mjs';
import {
  newProject, normalizeProject, defaultInstrument, eventsBetween, automationValue, projectEndBeat,
} from '../public/music/schema.mjs';
import { starterSong, MUSIC_TEMPLATES } from '../src/music/templates.js';
import { renderMusicProject } from '../src/music/render.js';
import { applyMusicEdits, generateIntoProject } from '../src/music/edit.js';
import { exportMidi, parseMidi, importMidiIntoProject } from '../public/music/midi.mjs';
import {
  encodeWav, decodeWav, peakOf, pitchShiftChannel, timeStretchChannel,
  compressorCurve, limiterCurve, gateCurve,
} from '../public/music/dsp.mjs';
import { drumsForStyle, progressionChords, melodyFromScale } from '../public/music/theory.mjs';

test('ten instrument families and more than fifty presets', () => {
  assert.equal(INSTRUMENT_TYPES.length, 10);
  assert.ok(PRESETS.length >= 50, `only ${PRESETS.length} presets`);
  for (const type of INSTRUMENT_TYPES) {
    assert.ok(PRESETS.some((preset) => preset.type === type.id), `${type.id} has no preset`);
  }
  const pianos = PRESETS.filter((preset) => preset.type === 'piano');
  assert.ok(new Set(pianos.map((preset) => JSON.stringify(preset.params))).size > 1);
});

test('all required effects exist', () => {
  const names = new Set(EFFECT_TYPES.map((fx) => fx.type));
  for (const required of ['eq', 'compressor', 'limiter', 'reverb', 'delay', 'distortion', 'chorus', 'phaser', 'flanger', 'lowpass', 'highpass', 'widener', 'gate']) {
    assert.ok(names.has(required), `missing ${required}`);
  }
  assert.ok(compressorCurve(effectDefaults('compressor')).length > 100);
  assert.ok(limiterCurve(effectDefaults('limiter')).length > 100);
  assert.ok(gateCurve(effectDefaults('gate')).length > 100);
});

test('starter song is complete and templates build', () => {
  const project = starterSong();
  assert.equal(project.bpm, 84);
  assert.equal(project.tracks.length, 6);
  assert.ok(project.patterns.reduce((sum, pattern) => sum + pattern.notes.length, 0) > 200);
  assert.ok(project.clips.length >= 6);
  assert.ok(project.automation.length >= 4);
  assert.ok(project.tracks.some((track) => project.mixer.channels[track.id].effects.length > 0));
  assert.equal(projectEndBeat(project), 64);
  const events = eventsBetween(project, 0, 64);
  assert.ok(events.filter((event) => event.kind === 'note').length > 200);
  const reloaded = normalizeProject(JSON.parse(JSON.stringify(project)));
  assert.deepEqual(reloaded, project);
  for (const template of MUSIC_TEMPLATES) {
    const built = template.build();
    assert.ok(built.tracks.length >= 2, `${template.id} has no tracks`);
    assert.ok(built.patterns.length >= 1, `${template.id} has no patterns`);
  }
});

test('automation curves interpolate and hold', () => {
  const points = [{ t: 0, value: 0.2 }, { t: 4, value: 1, curve: 'hold' }, { t: 8, value: 0, curve: 'linear' }];
  assert.equal(automationValue(points, 0), 0.2);
  assert.ok(Math.abs(automationValue(points, 2) - 0.6) < 1e-9);
  assert.equal(automationValue(points, 5), 1);
  assert.equal(automationValue(points, 6), 1);
  assert.equal(automationValue(points, 99), 0);
});

test('theory generators produce musical material', () => {
  const chords = progressionChords('A', 'minor', 'minorPop', 3, 2);
  assert.equal(chords.length, 4);
  assert.ok(chords.every((chord) => chord.notes.length >= 3));
  const drums = drumsForStyle('house', 2);
  assert.ok(drums.length > 16);
  assert.ok(drums.every((note) => DRUM_MAP.some((row) => row.pitch === note.pitch)));
  const melody = melodyFromScale('A', 'pentatonicMinor', 2, { seed: 3 });
  assert.ok(melody.length > 4);
  assert.ok(melody.every((note) => note.start >= 0 && note.start < 8));
});

test('WAV round-trips 16, 24 and 32-bit float', () => {
  const left = Float32Array.from([0, 0.25, -0.5, 0.382, 0.999, -1]);
  const right = Float32Array.from([0, -0.25, 0.5, -0.999, -0.382, 1]);
  for (const depth of [16, 24, 32]) {
    const bytes = encodeWav([left, right], 44100, depth);
    assert.equal(Buffer.from(bytes.slice(0, 4)).toString(), 'RIFF');
    const decoded = decodeWav(bytes);
    assert.equal(decoded.sampleRate, 44100);
    assert.equal(decoded.channels.length, 2);
    assert.equal(decoded.channels[0].length, 6);
    assert.ok(Math.abs(decoded.channels[0][1] - 0.25) < 0.001);
  }
});

test('pitch shift and time stretch keep the buffer non-silent', () => {
  const input = Float32Array.from({ length: 4410 }, (_, i) => Math.sin((2 * Math.PI * 220 * i) / 44100) * 0.6);
  const shifted = pitchShiftChannel(input, 7);
  const stretched = timeStretchChannel(input, 2);
  assert.ok(peakOf([shifted]) > 0.2);
  assert.ok(peakOf([stretched]) > 0.2);
  assert.ok(Math.abs(stretched.length - input.length * 2) < 10);
});

test('server renders a song excerpt without silence', async () => {
  const project = starterSong();
  const result = await renderMusicProject(project, { sampleRate: 44100, fromBeat: 32, toBeat: 40 });
  assert.ok(result.seconds > 8);
  assert.ok(result.rms > 0.05, `song excerpt is too quiet (rms ${result.rms})`);
  assert.ok(result.peak > 0.2 && result.peak <= 1, `unexpected peak ${result.peak}`);
  for (const sample of result.channels[0].slice(0, 1000)) assert.ok(Number.isFinite(sample));
});

test('library sampler renders real audio', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cascade-music-lib-'));
  process.env.MUSIC_LIBRARY_DIR = dir;
  const { ensureLibrary } = await import('../src/music/library.js');
  const items = ensureLibrary();
  assert.ok(items.length >= 15);
  assert.ok(items.every((item) => item.license === 'CC0-1.0'));
  const project = newProject({ name: 'Sampler test', bpm: 120 });
  project.instruments = [defaultInstrument('sampler', 'sampler-clean')];
  project.instruments[0].params.sampler.assetId = 'asset_kick';
  project.assets = [{ id: 'asset_kick', libraryId: 'kick-deep', fileId: null, name: 'Kick', duration: 0.5, sampleRate: 44100, channels: 1 }];
  project.tracks = [{ id: 'trk_sampler', name: 'Sampler', type: 'instrument', instrumentId: project.instruments[0].id, color: '#22d3ee', height: 58 }];
  project.patterns = [{ id: 'pat_sampler', trackId: 'trk_sampler', name: 'Sampler', length: 2, notes: [{ id: 'n1', pitch: 60, start: 0, duration: 1, velocity: 0.9 }] }];
  project.clips = [{ id: 'clip_sampler', trackId: 'trk_sampler', patternId: 'pat_sampler', start: 0, length: 2, offset: 0, pitch: 0, stretch: 1 }];
  project.mixer = null;
  const result = await renderMusicProject(normalizeProject(project), { sampleRate: 44100, toBeat: 2 });
  assert.ok(peakOf(result.channels) > 0.01, 'sampler rendered silence');
});

test('MIDI export/import round-trips tracks and notes', () => {
  const project = starterSong();
  const bytes = exportMidi(project);
  assert.equal(String.fromCharCode(...bytes.slice(0, 4)), 'MThd');
  const parsed = parseMidi(bytes);
  assert.ok(parsed.tracks.length >= 2);
  assert.equal(parsed.tempos[0].bpm, 84);
  const imported = newProject();
  const summary = importMidiIntoProject(imported, bytes);
  assert.ok(summary.tracks.length >= 2);
  assert.ok(summary.tracks.some((track) => track.notes > 0));
});

test('MCP edits use the editor model and validate operations', () => {
  const project = starterSong();
  const beforeTracks = project.tracks.length;
  const beforeEffects = project.mixer.channels.trk_lead.effects.length;
  const result = applyMusicEdits(project, [
    { op: 'add_track', name: 'Agent Bass', presetId: 'bass-acid', patternLength: 8 },
    { op: 'add_notes', patternId: 'pat_lead', notes: [{ pitch: 69, start: 0, duration: 1, velocity: 0.8 }] },
    { op: 'add_effect', target: 'trk_lead', effectType: 'delay', params: { mix: 0.2 } },
    { op: 'set_mixer', trackId: 'trk_drums', gain: 0.55 },
    { op: 'add_automation', target: 'track.trk_lead.volume', points: [{ t: 0, value: 0.2 }, { t: 8, value: 0.9 }] },
    { op: 'set_loop', enabled: true, start: 4, end: 20 },
  ]);
  assert.equal(result.project.tracks.length, beforeTracks + 1);
  assert.ok(result.project.mixer.channels.trk_lead.effects.length >= beforeEffects + 1);
  assert.equal(result.project.mixer.channels.trk_drums.gain, 0.55);
  assert.equal(result.project.loop.end, 20);
  assert.ok(result.project.automation.some((lane) => lane.target === 'track.trk_lead.volume'));
  assert.ok(result.summary.tracks >= 1);
  assert.ok(result.summary.notes >= 1);
});

test('MCP generators add material and reject bad input', () => {
  const project = starterSong();
  const drums = generateIntoProject(project, { type: 'drums', style: 'trap', bars: 2 });
  assert.equal(drums.summary.trackId, 'trk_drums');
  assert.ok(drums.summary.notes > 10);
  const chords = generateIntoProject(project, { type: 'chords', bars: 4, style: 'minorPop' });
  assert.ok(chords.summary.trackId);
  assert.ok(chords.project.tracks.length >= project.tracks.length);
  assert.throws(() => applyMusicEdits(project, [{ op: 'warp_time' }]), /unknown edit operation/);
  assert.throws(() => generateIntoProject(project, { type: 'teleport' }), /unknown generator/);
});
