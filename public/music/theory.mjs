/* Cascade Music Studio — scales, chords and musical generators.
 *
 * Pure functions shared by the editor and the MCP tools. Drum generators use
 * GM pitches (36 kick, 38 snare, 42 closed hat, 39 clap, 46 open hat) so the
 * step sequencer, piano roll and exported MIDI describe the same performance. */

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export const SCALES = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  harmonicMinor: [0, 2, 3, 5, 7, 8, 11],
  melodicMinor: [0, 2, 3, 5, 7, 9, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  locrian: [0, 1, 3, 5, 6, 8, 10],
  pentatonicMajor: [0, 2, 4, 7, 9],
  pentatonicMinor: [0, 3, 5, 7, 10],
  blues: [0, 3, 5, 6, 7, 10],
  wholeTone: [0, 2, 4, 6, 8, 10],
  chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
};

export const CHORD_TYPES = {
  maj: [0, 4, 7],
  min: [0, 3, 7],
  dim: [0, 3, 6],
  aug: [0, 4, 8],
  sus2: [0, 2, 7],
  sus4: [0, 5, 7],
  five: [0, 7],
  six: [0, 4, 7, 9],
  m6: [0, 3, 7, 9],
  maj7: [0, 4, 7, 11],
  min7: [0, 3, 7, 10],
  dom7: [0, 4, 7, 10],
  dim7: [0, 3, 6, 9],
  m7b5: [0, 3, 6, 10],
  add9: [0, 4, 7, 14],
  madd9: [0, 3, 7, 14],
  nine: [0, 4, 7, 10, 14],
  m9: [0, 3, 7, 10, 14],
  maj9: [0, 4, 7, 11, 14],
};

export const PROGRESSIONS = {
  pop: ['I', 'V', 'vi', 'IV'],
  popPunk: ['I', 'V', 'vi', 'iii'],
  minorPop: ['i', 'VI', 'III', 'VII'],
  deepMinor: ['i', 'iv', 'VI', 'V'],
  edm: ['vi', 'IV', 'I', 'V'],
  house: ['i', 'VII', 'VI', 'VII'],
  jazz: ['ii7', 'V7', 'Imaj7', 'vi7'],
  jazzMinor: ['ii7b5', 'V7', 'i', 'VI'],
  lofi: ['Imaj7', 'vi7', 'ii7', 'V7'],
  cinematic: ['i', 'VI', 'III', 'VII'],
  blues: ['I7', 'IV7', 'I7', 'V7'],
  dorian: ['i', 'IV', 'i', 'VII'],
};

const SEMITONE = { c: 0, 'c#': 1, db: 1, d: 2, 'd#': 3, eb: 3, e: 4, f: 5, 'f#': 6, gb: 6, g: 7, 'g#': 8, ab: 8, a: 9, 'a#': 10, bb: 10, b: 11 };
const ROMAN_DEGREE = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7 };
const MAJOR_STEPS = [0, 2, 4, 5, 7, 9, 11];

export function noteToSemitone(name) {
  return SEMITONE[String(name || 'C').trim().toLowerCase().replace('♯', '#').replace('♭', 'b')] ?? 0;
}

export function keyRootMidi(key = 'C', octave = 4) {
  return (Number(octave) + 1) * 12 + noteToSemitone(key);
}

export function midiNoteName(pitch) {
  const value = Math.round(Number(pitch) || 60);
  return `${NOTE_NAMES[((value % 12) + 12) % 12]}${Math.floor(value / 12) - 1}`;
}

export function scalePitches(key = 'C', scale = 'minor', octave = 3) {
  const root = keyRootMidi(key, octave);
  return (SCALES[scale] || SCALES.major).map((interval) => root + interval);
}

export function chordNotes(midiRoot, type = 'maj') {
  return (CHORD_TYPES[type] || CHORD_TYPES.maj).map((interval) => midiRoot + interval);
}

/** Roman numeral analysis: i, VI, bIII, Imaj7, V7, vii°, IVsus4. */
export function parseRoman(roman) {
  const raw = String(roman || 'I').trim();
  const accidental = raw.startsWith('b') ? -1 : raw.startsWith('#') ? 1 : 0;
  const body = raw.slice(accidental ? 1 : 0);
  const match = /^(VII|VI|V|IV|III|II|I|vii|vi|v|iv|iii|ii|i)/.exec(body);
  const numeral = match ? match[0] : 'I';
  const lower = numeral === numeral.toLowerCase();
  const degree = ROMAN_DEGREE[numeral.toLowerCase()] || 1;
  const suffix = body.slice(numeral.length).toLowerCase();
  const explicit = suffix.length > 0;
  let quality = lower ? 'min' : 'maj';
  if (/^(°|o|dim)/.test(suffix)) quality = 'dim';
  else if (/^(aug|\+)/.test(suffix)) quality = 'aug';
  else if (/^sus2/.test(suffix)) quality = 'sus2';
  else if (/^sus/.test(suffix)) quality = 'sus4';
  else if (/^maj9/.test(suffix)) quality = 'maj9';
  else if (/^maj7/.test(suffix)) quality = 'maj7';
  else if (/^maj/.test(suffix)) quality = 'maj';
  else if (/^m7b5/.test(suffix)) quality = 'm7b5';
  else if (/^m7/.test(suffix)) quality = 'min7';
  else if (/^m9/.test(suffix)) quality = 'm9';
  else if (/^m6/.test(suffix)) quality = 'm6';
  else if (/^(min|m)/.test(suffix)) quality = 'min';
  else if (/^7/.test(suffix)) quality = lower ? 'min7' : 'dom7';
  else if (/^9/.test(suffix)) quality = lower ? 'm9' : 'nine';
  else if (/^6/.test(suffix)) quality = lower ? 'm6' : 'six';
  else if (/^add9/.test(suffix)) quality = lower ? 'madd9' : 'add9';
  return { degree, accidental, quality, lower, explicit };
}

export function chordFromRoman(key = 'C', scale = 'minor', roman = 'i', octave = 3) {
  const { degree, accidental, quality } = parseRoman(roman);
  const root = keyRootMidi(key, octave) + MAJOR_STEPS[(degree - 1) % 7] + 12 * Math.floor((degree - 1) / 7) + accidental;
  return {
    roman,
    degree,
    type: quality,
    root,
    notes: chordNotes(root, quality),
    start: 0,
  };
}

export function progressionChords(key = 'C', scale = 'minor', style = 'minorPop', octave = 3, beatsPerBar = 4) {
  const steps = PROGRESSIONS[style] || PROGRESSIONS.pop;
  return steps.map((roman, index) => ({ ...chordFromRoman(key, scale, roman, octave), roman, start: index * beatsPerBar }));
}

/* ------------------------------------------------------------------------- */
/* Generators                                                                */
/* ------------------------------------------------------------------------- */

export function drumsForStyle(style = 'house', bars = 1) {
  const notes = [];
  const steps = Math.max(1, Math.round(bars * 16));
  const add = (pitch, step, velocity = 0.9, duration = 0.18) => notes.push({ pitch, start: step / 4, duration, velocity });
  const styleName = String(style || 'house').toLowerCase();
  const four = /house|techno|disco|edm|dance/.test(styleName);
  const trap = /trap|hiphop|hip-hop|drill/.test(styleName);
  const rock = /rock|pop|acoustic|indie/.test(styleName);
  const lofi = /lofi|lo-fi|chill|jazz/.test(styleName);
  for (let step = 0; step < steps; step += 1) {
    const inBar = step % 16;
    if (four) {
      if (inBar % 4 === 0) add(36, step, 0.95, 0.2);
      if (inBar === 4 || inBar === 12) add(38, step, 0.9, 0.15);
      if (inBar % 4 === 2) add(46, step, 0.45, 0.12);
      add(42, step, inBar % 2 === 0 ? 0.45 : 0.3, 0.08);
    } else if (trap) {
      if (inBar === 0 || inBar === 6 || inBar === 10) add(36, step, 0.95, 0.25);
      if (inBar === 4 || inBar === 12) add(38, step, 0.9, 0.15);
      if (inBar % 2 === 0) add(42, step, 0.35, 0.06);
      if (inBar % 4 === 3) add(42, step, 0.25, 0.05);
    } else if (rock) {
      if (inBar === 0 || inBar === 8) add(36, step, 0.95, 0.2);
      if (inBar === 4 || inBar === 12) add(38, step, 0.95, 0.2);
      add(42, step, inBar % 2 === 0 ? 0.5 : 0.28, 0.08);
      if (inBar === 14) add(46, step, 0.4, 0.3);
    } else if (lofi) {
      if (inBar === 0 || inBar === 10) add(36, step, 0.85, 0.25);
      if (inBar === 4 || inBar === 12) add(38, step, 0.8, 0.18);
      add(42, step, 0.25, 0.06);
      if (inBar === 7 || inBar === 15) add(42, step, 0.35, 0.05);
    } else {
      if (inBar % 4 === 0) add(36, step, 0.9, 0.2);
      if (inBar === 4 || inBar === 12) add(38, step, 0.85, 0.16);
      add(42, step, 0.28, 0.06);
    }
    if (inBar === 0 && Math.floor(step / 16) % 4 === 0) add(49, step, 0.5, 0.9);
    if (inBar === 14 && Math.floor(step / 16) % 2 === 1) add(46, step, 0.4, 0.25);
  }
  return humanize(notes, 0.02, 0.02, 11);
}

export function basslineForChords(chords, { style = 'root', beatsPerBar = 4 } = {}) {
  const notes = [];
  for (const chord of chords) {
    let root = chord.root - 12;
    while (root < 28) root += 12;
    while (root > 55) root -= 12;
    const start = chord.start;
    if (style === 'eighths') {
      for (let i = 0; i < 8; i += 1) {
        notes.push({ pitch: i % 2 === 1 ? root + 12 : root, start: start + i * (beatsPerBar / 8), duration: (beatsPerBar / 8) * 0.8, velocity: i % 2 === 0 ? 0.85 : 0.65 });
      }
    } else if (style === 'walking') {
      const fifth = root + 7;
      notes.push({ pitch: root, start, duration: 1, velocity: 0.9 });
      notes.push({ pitch: fifth, start: start + 1, duration: 1, velocity: 0.8 });
      notes.push({ pitch: root + 12, start: start + 2, duration: 1, velocity: 0.85 });
      notes.push({ pitch: fifth - 2, start: start + 3, duration: 1, velocity: 0.8 });
    } else {
      notes.push({ pitch: root, start, duration: beatsPerBar * 0.9, velocity: 0.9 });
    }
  }
  return humanize(notes, 0.012, 0.03, 3);
}

export function arpForChords(chords, { beatsPerBar = 4, pattern = 'up', rate = 0.5, octave = 0 } = {}) {
  const notes = [];
  for (const chord of chords) {
    const pitches = chord.notes.map((pitch) => pitch + 12 * octave);
    const order = pattern === 'down' ? [...pitches].reverse() : pattern === 'updown' ? [...pitches, ...pitches.slice(1, -1).reverse()] : pitches;
    const count = Math.max(1, Math.round(beatsPerBar / rate));
    for (let i = 0; i < count; i += 1) {
      notes.push({ pitch: order[i % order.length], start: chord.start + i * rate, duration: rate * 0.9, velocity: 0.7 + (i % 2) * 0.12 });
    }
  }
  return humanize(notes, 0.01, 0.03, 5);
}

export function seededRandom(seed) {
  let state = (Number(seed) || 1) >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export function melodyFromScale(key = 'C', scale = 'minor', bars = 2, { octave = 4, seed = 7, rhythm = 'eighths', range = 12 } = {}) {
  const random = seededRandom(seed);
  const pitches = scalePitches(key, scale, octave);
  const notes = [];
  const stepsPerBar = rhythm === 'sixteenths' ? 16 : rhythm === 'quarters' ? 4 : 8;
  const step = 4 / stepsPerBar;
  for (let bar = 0; bar < bars; bar += 1) {
    for (let stepIndex = 0; stepIndex < stepsPerBar; stepIndex += 1) {
      const roll = random();
      if (stepIndex % 4 === 0 ? roll < 0.55 : roll < 0.32) {
        const index = Math.floor(random() * pitches.length);
        const pitch = pitches[index] + (random() < 0.18 ? 12 : 0);
        notes.push({
          pitch: Math.min(108, Math.max(24, pitch)),
          start: bar * 4 + stepIndex * step,
          duration: step * (random() < 0.25 ? 2 : 0.9),
          velocity: 0.6 + random() * 0.35,
        });
      }
    }
  }
  return humanize(notes, 0.015, 0.02, seed + 1);
}

export function humanize(notes, timing = 0.01, velocity = 0, seed = 1) {
  const random = seededRandom(seed);
  return notes.map((note) => ({
    ...note,
    start: Math.max(0, Math.round((note.start + (random() * 2 - 1) * timing) * 10000) / 10000),
    velocity: Math.max(0.05, Math.min(1, note.velocity + (random() * 2 - 1) * velocity)),
  }));
}

export function quantizeNotes(notes, grid = 0.25) {
  const step = Math.max(0.0625, Number(grid) || 0.25);
  return notes.map((note) => ({ ...note, start: Math.round(note.start / step) * step }));
}

export function transposeNotes(notes, semitones = 0) {
  return notes.map((note) => ({ ...note, pitch: Math.max(0, Math.min(127, Math.round(note.pitch + semitones))) }));
}

export const GENERATOR_STYLES = [
  { id: 'house', label: 'House' },
  { id: 'techno', label: 'Techno' },
  { id: 'trap', label: 'Trap' },
  { id: 'rock', label: 'Rock / pop' },
  { id: 'lofi', label: 'Lo-fi' },
];

export const BASS_STYLES = [
  { id: 'root', label: 'Root notes' },
  { id: 'eighths', label: 'Eighth pulse' },
  { id: 'walking', label: 'Walking' },
];
