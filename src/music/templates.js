/* Cascade Music Studio — built-in projects.
 *
 * `starterSong` is a complete original arrangement (drums, bass, chords,
 * arpeggio, melody, pad, automation and mixer effects). It is also used by the
 * render tests as the mandatory end-to-end song. */

import { newProject, defaultInstrument, normalizeProject } from '../../public/music/schema.mjs';
import { normalizeEffect, defaultEffectChain } from '../../public/music/effects.mjs';
import { drumsForStyle, progressionChords, melodyFromScale, quantizeNotes } from '../../public/music/theory.mjs';

const fx = (id, type, params = {}) => normalizeEffect({ id, type, params });

function notes(list, prefix) {
  return list.map((note, index) => ({
    id: `${prefix}${index}`,
    pitch: Math.round(note.pitch),
    start: Math.round(note.start * 10000) / 10000,
    duration: Math.max(0.0625, Math.round((note.duration || 0.5) * 10000) / 10000),
    velocity: Math.max(0.05, Math.min(1, note.velocity ?? 0.85)),
  }));
}

export function blankMusicProject(name = 'Untitled song') {
  return newProject({ name });
}

export function starterSong(name = 'Neon Rain') {
  const project = newProject({ name, bpm: 84, swing: 0.12, loop: { enabled: true, start: 16, end: 48 } });
  const chords = progressionChords('A', 'minor', 'lofi', 3, 2); // i – VI – III – VII, two beats each
  const progression = [...chords, ...chords];

  const instruments = [
    defaultInstrument('drums', 'drums-909', { id: 'ins_drums', name: '909 Drums' }),
    defaultInstrument('bass', 'bass-finger', { id: 'ins_bass', name: 'Finger Bass' }),
    defaultInstrument('epiano', 'epiano-rhodes', { id: 'ins_keys', name: 'Rhodes' }),
    defaultInstrument('synth', 'synth-pluck', { id: 'ins_arp', name: 'Pluck Arp' }),
    defaultInstrument('synth', 'synth-warm-pulse', { id: 'ins_lead', name: 'Lead Pulse' }),
    defaultInstrument('pad', 'pad-warm', { id: 'ins_pad', name: 'Warm Pad' }),
  ];
  const tracks = [
    { id: 'trk_drums', name: 'Drums', instrumentId: 'ins_drums', color: '#f97316' },
    { id: 'trk_bass', name: 'Bass', instrumentId: 'ins_bass', color: '#22d3ee' },
    { id: 'trk_keys', name: 'Rhodes', instrumentId: 'ins_keys', color: '#a78bfa' },
    { id: 'trk_arp', name: 'Arp', instrumentId: 'ins_arp', color: '#34d399' },
    { id: 'trk_lead', name: 'Lead', instrumentId: 'ins_lead', color: '#f472b6' },
    { id: 'trk_pad', name: 'Pad', instrumentId: 'ins_pad', color: '#fbbf24' },
  ].map((track, index) => ({ ...track, type: 'instrument', height: 58, armed: false, color: track.color || ['#f97316', '#22d3ee'][index % 2] }));

  // Drums: two bars of lo-fi groove, repeated by the playlist clip.
  const drumPattern = notes(drumsForStyle('lofi', 2).map((note) => ({ ...note, start: note.start + 0.01 })), 'dn');
  // Bass: root/octave eighth pulse under each chord.
  const bassNotes = [];
  progression.forEach((chord, index) => {
    let root = chord.root - 12;
    while (root < 28) root += 12;
    while (root > 50) root -= 12;
    for (let step = 0; step < 4; step += 1) {
      bassNotes.push({ pitch: step % 2 === 1 ? root + 12 : root, start: index * 2 + step * 0.5, duration: 0.4, velocity: step % 2 === 0 ? 0.9 : 0.65 });
    }
  });
  // Rhodes: smooth seventh voicings around middle C.
  const keyNotes = [];
  progression.forEach((chord, index) => {
    const voicing = chord.notes.map((pitch) => pitch + 12);
    voicing.forEach((pitch) => {
      keyNotes.push({ pitch, start: index * 2, duration: 1.8, velocity: 0.52 });
    });
  });
  // Arpeggio: 16th-note lift through the same chords.
  const arpNotes = [];
  progression.forEach((chord, index) => {
    const pitches = chord.notes.map((pitch) => pitch + 24);
    const order = [pitches[0], pitches[1], pitches[2], pitches[1] + 12];
    for (let step = 0; step < 8; step += 1) {
      arpNotes.push({ pitch: order[step % order.length], start: index * 2 + step * 0.25, duration: 0.22, velocity: 0.5 + (step % 2) * 0.16 });
    }
  });
  // Pad: long roots and fifths for the intro and breakdown.
  const padNotes = [];
  progression.forEach((chord, index) => {
    const root = chord.root;
    [root - 12, root - 5, root].forEach((pitch) => {
      padNotes.push({ pitch: Math.max(36, pitch), start: index * 2, duration: 1.95, velocity: 0.42 });
    });
  });
  // Lead: a generated pentatonic phrase, quantized so it sits on the grid.
  const melody = quantizeNotes(melodyFromScale('A', 'pentatonicMinor', 4, { octave: 4, seed: 21, rhythm: 'eighths' }), 0.125)
    .filter((note) => note.start < 16)
    .sort((a, b) => a.start - b.start);

  project.instruments = instruments;
  project.tracks = tracks;
  project.patterns = [
    { id: 'pat_drums', trackId: 'trk_drums', name: 'Lo-fi groove', length: 8, notes: drumPattern },
    { id: 'pat_bass', trackId: 'trk_bass', name: 'Bass pulse', length: 8, notes: notes(bassNotes, 'bn') },
    { id: 'pat_keys', trackId: 'trk_keys', name: 'Rhodes chords', length: 8, notes: notes(keyNotes, 'kn') },
    { id: 'pat_arp', trackId: 'trk_arp', name: 'Arp 16ths', length: 8, notes: notes(arpNotes, 'an') },
    { id: 'pat_lead', trackId: 'trk_lead', name: 'Lead phrase', length: 16, notes: notes(melody, 'ln') },
    { id: 'pat_pad', trackId: 'trk_pad', name: 'Pad bed', length: 8, notes: notes(padNotes, 'pn') },
  ];
  project.clips = [
    { id: 'clip_pad', trackId: 'trk_pad', patternId: 'pat_pad', start: 0, length: 64 },
    { id: 'clip_drums', trackId: 'trk_drums', patternId: 'pat_drums', start: 8, length: 56 },
    { id: 'clip_bass', trackId: 'trk_bass', patternId: 'pat_bass', start: 16, length: 48 },
    { id: 'clip_keys', trackId: 'trk_keys', patternId: 'pat_keys', start: 16, length: 48 },
    { id: 'clip_arp', trackId: 'trk_arp', patternId: 'pat_arp', start: 24, length: 32 },
    { id: 'clip_lead', trackId: 'trk_lead', patternId: 'pat_lead', start: 32, length: 32 },
  ];

  project.mixer = {
    channels: {
      trk_drums: { gain: 0.7, pan: 0, mute: false, solo: false, sends: { reverb: 0.08, delay: 0 }, effects: [fx('fx_drums_eq', 'eq', { highGain: 2.5, lowGain: 1.5 }), fx('fx_drums_comp', 'compressor', { threshold: -18, ratio: 3, makeup: 4 })] },
      trk_bass: { gain: 0.68, pan: 0, mute: false, solo: false, sends: { reverb: 0, delay: 0 }, effects: [fx('fx_bass_comp', 'compressor', { threshold: -20, ratio: 4, makeup: 3 }), fx('fx_bass_lp', 'lowpass', { freq: 7500, q: 0.7 })] },
      trk_keys: { gain: 0.5, pan: -0.12, mute: false, solo: false, sends: { reverb: 0.18, delay: 0.12 }, effects: [fx('fx_keys_chorus', 'chorus', { rate: 0.45, depth: 0.35, mix: 0.3 }), fx('fx_keys_reverb', 'reverb', { size: 1.1, decay: 0.68, damping: 0.5, mix: 0.22, preDelay: 0.025 }), fx('fx_keys_eq', 'eq', { lowGain: -2, midGain: 1.5, highGain: -1 })] },
      trk_arp: { gain: 0.4, pan: 0.22, mute: false, solo: false, sends: { reverb: 0.25, delay: 0.18 }, effects: [fx('fx_arp_eq', 'eq', { lowGain: -6, highGain: 2 })] },
      trk_lead: { gain: 0.46, pan: 0.04, mute: false, solo: false, sends: { reverb: 0.2, delay: 0.24 }, effects: [fx('fx_lead_comp', 'compressor', { threshold: -24, ratio: 3.5, makeup: 5 }), fx('fx_lead_eq', 'eq', { midGain: 2, highGain: 1 })] },
      trk_pad: { gain: 0.36, pan: 0, mute: false, solo: false, sends: { reverb: 0.32, delay: 0.08 }, effects: [fx('fx_pad_chorus', 'chorus', { rate: 0.18, depth: 0.5, mix: 0.45, spread: 0.8 }), fx('fx_pad_reverb', 'reverb', { size: 1.5, decay: 0.78, damping: 0.35, mix: 0.3, preDelay: 0.04 })] },
    },
    returns: {
      reverb: { id: 'reverb', name: 'Reverb', gain: 0.72, effects: defaultEffectChain('reverb') },
      delay: { id: 'delay', name: 'Delay', gain: 0.6, effects: defaultEffectChain('delay') },
    },
    master: { volume: 0.8, effects: [fx('master_limiter', 'limiter', { ceiling: -0.8 })] },
  };
  project.automation = [
    { id: 'auto_pad_volume', target: 'track.trk_pad.volume', enabled: true, points: [
      { t: 0, value: 0.05 }, { t: 8, value: 0.5 }, { t: 16, value: 0.42 }, { t: 56, value: 0.42 }, { t: 63.5, value: 0.02 },
    ] },
    { id: 'auto_arp_volume', target: 'track.trk_arp.volume', enabled: true, points: [
      { t: 22, value: 0 }, { t: 26, value: 0.4 }, { t: 54, value: 0.36 }, { t: 56, value: 0 },
    ] },
    { id: 'auto_lead_volume', target: 'track.trk_lead.volume', enabled: true, points: [
      { t: 30, value: 0 }, { t: 32, value: 0.46 }, { t: 62, value: 0.42 }, { t: 64, value: 0 },
    ] },
    { id: 'auto_keys_cutoff', target: 'track.trk_keys.cutoff', enabled: true, points: [
      { t: 16, value: 900 }, { t: 24, value: 6500 }, { t: 48, value: 3200 }, { t: 64, value: 9000 },
    ] },
    { id: 'auto_keys_verb', target: 'effect.fx_keys_reverb.mix', enabled: true, points: [
      { t: 16, value: 0.12 }, { t: 40, value: 0.36 }, { t: 64, value: 0.2 },
    ] },
    { id: 'auto_bass_cutoff', target: 'track.trk_bass.cutoff', enabled: true, points: [
      { t: 16, value: 500 }, { t: 20, value: 2200 }, { t: 48, value: 1100 },
    ] },
  ];
  project.settings = {
    grid: 0.125,
    key: 'A',
    scale: 'minor',
    snap: true,
    metronome: false,
    countInBars: 1,
    zoom: 1,
    patternView: 'piano',
    selectedTrackId: 'trk_lead',
    selectedPatternId: 'pat_lead',
    selectedClipId: 'clip_lead',
    selectedInstrumentId: 'ins_lead',
  };
  return normalizeProject(project);
}

export const MUSIC_TEMPLATES = [
  {
    id: 'music-blank',
    name: 'Blank music project',
    kind: 'music',
    category: 'blank',
    description: 'A four-channel starting point with a drum machine, bass, piano and lead synth.',
    build: () => blankMusicProject(),
  },
  {
    id: 'music-neon-rain',
    name: 'Neon Rain (starter song)',
    kind: 'music',
    category: 'personal',
    description: 'An original 84 BPM lo-fi song with drums, bass, Rhodes chords, arpeggio, lead melody, pad, automation and mixer effects.',
    build: () => starterSong('Neon Rain'),
  },
  {
    id: 'music-house-sketch',
    name: 'House sketch',
    kind: 'music',
    category: 'personal',
    description: 'A 124 BPM four-on-the-floor sketch with a pumping bass and chord stabs.',
    build: () => {
      const project = starterSong('House Sketch');
      project.bpm = 124;
      project.name = 'House Sketch';
      project.swing = 0;
      project.loop = { enabled: true, start: 16, end: 48 };
      project.patterns.find((p) => p.id === 'pat_drums').notes = notes(drumsForStyle('house', 2).map((n) => ({ ...n, start: n.start + 0.005 })), 'hd');
      project.patterns.forEach((pattern) => {
        if (pattern.id !== 'pat_drums') pattern.notes = pattern.notes.map((note) => ({ ...note, start: note.start * 1.0, duration: Math.max(0.0625, note.duration * 0.5) }));
      });
      return normalizeProject(project);
    },
  },
];

export function musicTemplate(id) {
  return MUSIC_TEMPLATES.find((template) => template.id === id) || null;
}
