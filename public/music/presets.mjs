/* Cascade Music Studio — instruments and presets.
 *
 * All ten instrument families are rendered by the same engine (Web Audio in
 * the browser, web-audio-engine in Node). A preset is a complete parameter
 * set for its family, so loading one changes the sound, not just the name. */

export const INSTRUMENT_TYPES = [
  { id: 'piano', name: 'Piano', icon: 'piano', blurb: 'Additive strings with hammer noise' },
  { id: 'epiano', name: 'Electric piano', icon: 'piano', blurb: 'Two-operator FM tines' },
  { id: 'guitar', name: 'Guitar', icon: 'guitar', blurb: 'Karplus–Strong plucked string' },
  { id: 'bass', name: 'Bass', icon: 'guitar', blurb: 'Plucked and subtractive bass' },
  { id: 'drums', name: 'Drum machine', icon: 'drum', blurb: 'Synthesised drum kit' },
  { id: 'synth', name: 'Analog synth', icon: 'sliders-horizontal', blurb: 'Subtractive, unison and filter envelope' },
  { id: 'fm', name: 'FM synth', icon: 'radio', blurb: 'Two-operator frequency modulation' },
  { id: 'sampler', name: 'Sampler', icon: 'audio-waveform', blurb: 'Played, pitched and stretched audio' },
  { id: 'strings', name: 'Strings', icon: 'music-2', blurb: 'Bowed section with vibrato' },
  { id: 'pad', name: 'Pad & ambient', icon: 'cloud', blurb: 'Slow evolving textures' },
];

export const INSTRUMENT_TYPE_BY_ID = new Map(INSTRUMENT_TYPES.map((t) => [t.id, t]));

const env = (attack, decay, sustain, release) => ({ attack, decay, sustain, release });
const filter = (cutoff, resonance = 0.7, envAmount = 0, decay = 0.25, keyTrack = 0.35) => ({
  type: 'lowpass', cutoff, resonance, envAmount, decay, keyTrack,
});
const osc = (wave = 'sawtooth', unison = 2, spread = 10, extra = {}) => ({
  wave, unison, spread, octave: 0, sub: 0, noise: 0, ...extra,
});
const fm = (ratio = 2, index = 2, indexDecay = 0.35, feedback = 0) => ({ ratio, index, indexDecay, feedback });
const vibrato = (rate = 5.2, depth = 0, delay = 0.18) => ({ rate, depth, delay });
const piano = (partials = 6, bright = 0.6, decay = 2.2, hammer = 0.35, detune = 0.4) => ({ partials, bright, decay, hammer, detune });
const ks = (decay = 2.8, brightness = 0.45, pick = 0.3, sub = 0) => ({ decay, brightness, pick, sub });
const drums = (tone = 0.5, decay = 1, snap = 0.5, kickPitch = 1, hatDecay = 1) => ({ tone, decay, snap, kickPitch, hatDecay });

export function defaultParams(type) {
  const base = {
    level: 0.8,
    env: env(0.006, 0.35, 0.7, 0.3),
    filter: filter(6000, 0.7, 0.25, 0.3),
    osc: osc(),
    fm: fm(),
    vibrato: vibrato(),
    piano: piano(),
    ks: ks(),
    drums: drums(),
    sampler: { assetId: null, start: 0, reverse: false, loop: false, pitch: 0, gain: 1 },
    glide: 0,
  };
  switch (type) {
    case 'piano':
      return { ...base, env: env(0.002, 1.6, 0.2, 0.5), filter: filter(7000, 0.3, 0.15, 0.6), osc: osc('sine', 1, 0), piano: piano() };
    case 'epiano':
      return { ...base, env: env(0.004, 1.2, 0.32, 0.45), filter: filter(6000, 0.3, 0.2, 0.4), fm: fm(3.5, 1.4, 0.5) };
    case 'guitar':
      return { ...base, env: env(0.002, 0.9, 0.05, 0.35), filter: filter(5200, 0.4, 0.1, 0.3), ks: ks(3.2, 0.5, 0.35) };
    case 'bass':
      return { ...base, env: env(0.004, 0.5, 0.5, 0.15), filter: filter(1400, 0.9, 0.5, 0.2, 0.2), ks: ks(1.8, 0.25, 0.4, 0.35), osc: osc('sawtooth', 1, 0, { sub: 0.6 }) };
    case 'drums':
      return { ...base, env: env(0.001, 0.2, 0, 0.08), filter: filter(14000, 0.7, 0, 0.2), drums: drums() };
    case 'synth':
      return { ...base, env: env(0.008, 0.4, 0.65, 0.25), filter: filter(4200, 1.2, 0.55, 0.35), osc: osc('sawtooth', 3, 14), vibrato: vibrato(5.5, 0.04, 0.2) };
    case 'fm':
      return { ...base, env: env(0.004, 0.6, 0.6, 0.3), filter: filter(9000, 0.4, 0.15, 0.3), fm: fm(2, 2.2, 0.4) };
    case 'sampler':
      return { ...base, env: env(0.002, 0.2, 1, 0.12), filter: filter(16000, 0.6, 0, 0.2), sampler: { assetId: null, start: 0, reverse: false, loop: false, pitch: 0, gain: 1 } };
    case 'strings':
      return { ...base, env: env(0.35, 0.8, 0.82, 0.9), filter: filter(3600, 0.6, 0.2, 0.6), osc: osc('sawtooth', 3, 8), vibrato: vibrato(5.4, 0.14, 0.32) };
    case 'pad':
      return { ...base, env: env(1.2, 2, 0.9, 2.4), filter: filter(2400, 0.6, 0.2, 1.2), osc: osc('sawtooth', 3, 18), vibrato: vibrato(0.35, 0.05, 0.4) };
    default:
      return base;
  }
}

export const PRESETS = [
  /* ------------------------------------------------------------------ piano */
  { id: 'piano-grand', name: 'Concert Grand', type: 'piano', tags: ['acoustic', 'classical'], params: { level: 0.85, piano: piano(7, 0.72, 2.6, 0.3, 0.35), env: env(0.002, 1.9, 0.16, 0.6), filter: filter(7600, 0.3, 0.12, 0.7) } },
  { id: 'piano-upright', name: 'Bright Upright', type: 'piano', tags: ['acoustic', 'pop'], params: { level: 0.8, piano: piano(6, 0.85, 1.9, 0.42, 0.5), env: env(0.002, 1.4, 0.2, 0.45), filter: filter(8200, 0.35, 0.2, 0.5) } },
  { id: 'piano-felt', name: 'Soft Felt', type: 'piano', tags: ['acoustic', 'ambient'], params: { level: 0.85, piano: piano(5, 0.4, 2.2, 0.12, 0.3), env: env(0.006, 1.9, 0.22, 0.9), filter: filter(3200, 0.4, 0.08, 0.7) } },
  { id: 'piano-honky', name: 'Honky Tonk', type: 'piano', tags: ['acoustic', 'vintage'], params: { level: 0.72, piano: piano(6, 0.8, 1.7, 0.5, 1.4), env: env(0.002, 1.2, 0.18, 0.35), filter: filter(9000, 0.4, 0.25, 0.35) } },
  { id: 'piano-glass', name: 'Glass Piano', type: 'piano', tags: ['bright', 'cinematic'], params: { level: 0.7, piano: piano(8, 0.95, 3.2, 0.08, 0.15), env: env(0.003, 2.4, 0.12, 1.1), filter: filter(11000, 0.25, 0.1, 0.8) } },
  { id: 'piano-dark', name: 'Dark Grand', type: 'piano', tags: ['dark', 'cinematic'], params: { level: 0.9, piano: piano(5, 0.35, 3.4, 0.25, 0.6), env: env(0.003, 2.8, 0.2, 1.6), filter: filter(2400, 0.5, 0.05, 1.2) } },

  /* --------------------------------------------------------- electric piano */
  { id: 'epiano-rhodes', name: 'Classic Rhodes', type: 'epiano', tags: ['vintage', 'soul'], params: { level: 0.82, fm: fm(3.5, 1.5, 0.55), env: env(0.003, 1.4, 0.3, 0.5), filter: filter(4300, 0.4, 0.25, 0.4) } },
  { id: 'epiano-suitcase', name: 'Warm Suitcase', type: 'epiano', tags: ['vintage', 'warm'], params: { level: 0.78, fm: fm(2, 1.15, 0.8), env: env(0.006, 1.6, 0.36, 0.7), filter: filter(2800, 0.35, 0.15, 0.6) } },
  { id: 'epiano-tines', name: 'FM Tines', type: 'epiano', tags: ['bright', 'fm'], params: { level: 0.72, fm: fm(7, 1.2, 0.28), env: env(0.002, 1.1, 0.22, 0.4), filter: filter(9000, 0.3, 0.3, 0.3) } },
  { id: 'epiano-wurly', name: 'Wurly Grit', type: 'epiano', tags: ['vintage', 'gritty'], params: { level: 0.8, fm: fm(1.5, 2.6, 0.4), env: env(0.004, 0.9, 0.28, 0.35), filter: filter(3400, 0.8, 0.45, 0.3) } },
  { id: 'epiano-bell', name: 'Bell EP', type: 'epiano', tags: ['bell', 'bright'], params: { level: 0.66, fm: fm(9, 1.8, 0.9), env: env(0.002, 2.2, 0.08, 1.3), filter: filter(10500, 0.25, 0.2, 1) } },
  { id: 'epiano-mellow', name: 'Mellow EP', type: 'epiano', tags: ['mellow', 'lofi'], params: { level: 0.82, fm: fm(2.5, 0.8, 1), env: env(0.01, 1.9, 0.4, 1.1), filter: filter(1900, 0.4, 0.1, 0.8) } },

  /* ----------------------------------------------------------------- guitar */
  { id: 'guitar-nylon', name: 'Nylon String', type: 'guitar', tags: ['acoustic', 'latin'], params: { level: 0.85, ks: ks(3.2, 0.28, 0.18), env: env(0.003, 0.8, 0.03, 0.4), filter: filter(3800, 0.4, 0.1, 0.3) } },
  { id: 'guitar-steel', name: 'Steel String', type: 'guitar', tags: ['acoustic', 'folk'], params: { level: 0.85, ks: ks(4, 0.6, 0.4), env: env(0.002, 0.9, 0.04, 0.35), filter: filter(6500, 0.5, 0.12, 0.3) } },
  { id: 'guitar-clean', name: 'Clean Electric', type: 'guitar', tags: ['electric', 'pop'], params: { level: 0.8, ks: ks(5, 0.42, 0.28, 0.1), env: env(0.002, 1.2, 0.08, 0.5), filter: filter(4400, 0.6, 0.15, 0.4) } },
  { id: 'guitar-crunch', name: 'Crunch Electric', type: 'guitar', tags: ['electric', 'rock'], params: { level: 0.74, ks: ks(3.4, 0.55, 0.55, 0.18), env: env(0.002, 0.8, 0.1, 0.3), filter: filter(3300, 1.1, 0.35, 0.25) } },
  { id: 'guitar-funk', name: 'Muted Funk', type: 'guitar', tags: ['electric', 'funk'], params: { level: 0.78, ks: ks(0.7, 0.5, 0.6), env: env(0.001, 0.18, 0.02, 0.12), filter: filter(2600, 1.3, 0.4, 0.12) } },
  { id: 'guitar-harmonics', name: 'Harmonics', type: 'guitar', tags: ['electric', 'texture'], params: { level: 0.7, ks: ks(6, 0.85, 0.08, 0.2), env: env(0.004, 2.6, 0.05, 1.4), filter: filter(8200, 0.5, 0.1, 0.8) } },

  /* ------------------------------------------------------------------- bass */
  { id: 'bass-finger', name: 'Finger Bass', type: 'bass', tags: ['electric', 'pop'], params: { level: 0.85, ks: ks(2.2, 0.32, 0.35, 0.35), env: env(0.004, 0.6, 0.45, 0.2), filter: filter(1500, 0.9, 0.45, 0.2, 0.2) } },
  { id: 'bass-pick', name: 'Pick Bass', type: 'bass', tags: ['electric', 'rock'], params: { level: 0.82, ks: ks(2.6, 0.55, 0.6, 0.3), env: env(0.002, 0.45, 0.4, 0.16), filter: filter(2400, 1.2, 0.6, 0.16, 0.15) } },
  { id: 'bass-sub', name: 'Sub Bass', type: 'bass', tags: ['electronic', 'deep'], params: { level: 0.9, ks: ks(0.4, 0.05, 0, 0.9), env: env(0.01, 1.2, 0.85, 0.4), filter: filter(320, 0.7, 0.1, 0.4, 0.1), osc: osc('sine', 1, 0, { sub: 0.8 }) } },
  { id: 'bass-slap', name: 'Slap Bass', type: 'bass', tags: ['electric', 'funk'], params: { level: 0.8, ks: ks(1.4, 0.7, 0.8, 0.25), env: env(0.002, 0.3, 0.25, 0.12), filter: filter(2800, 1.6, 0.75, 0.12, 0.15) } },
  { id: 'bass-acid', name: 'Acid Bass', type: 'bass', tags: ['electronic', 'acid'], params: { level: 0.8, env: env(0.004, 0.42, 0.45, 0.14), filter: filter(900, 6.5, 0.85, 0.22, 0.1), osc: osc('sawtooth', 1, 0, { sub: 0.5 }) } },
  { id: 'bass-upright', name: 'Upright Bass', type: 'bass', tags: ['acoustic', 'jazz'], params: { level: 0.86, ks: ks(2.8, 0.22, 0.2, 0.5), env: env(0.008, 1.4, 0.28, 0.5), filter: filter(1100, 0.6, 0.15, 0.35, 0.1) } },

  /* ------------------------------------------------------------------ drums */
  { id: 'drums-808', name: '808 Kit', type: 'drums', tags: ['electronic', 'hiphop'], params: { level: 0.9, drums: drums(0.35, 1.4, 0.35, 0.82, 0.9) } },
  { id: 'drums-909', name: '909 Kit', type: 'drums', tags: ['electronic', 'house'], params: { level: 0.88, drums: drums(0.62, 0.9, 0.62, 1.1, 0.8) } },
  { id: 'drums-acoustic', name: 'Acoustic Kit', type: 'drums', tags: ['acoustic', 'rock'], params: { level: 0.85, drums: drums(0.5, 1, 0.5, 1, 1.15) } },
  { id: 'drums-lofi', name: 'Lo-Fi Kit', type: 'drums', tags: ['lofi', 'chill'], params: { level: 0.78, drums: drums(0.22, 0.8, 0.3, 0.92, 0.6) } },
  { id: 'drums-trap', name: 'Trap Kit', type: 'drums', tags: ['electronic', 'trap'], params: { level: 0.9, drums: drums(0.42, 0.7, 0.7, 0.72, 0.55) } },
  { id: 'drums-percussion', name: 'Percussion Kit', type: 'drums', tags: ['world', 'percussion'], params: { level: 0.8, drums: drums(0.7, 1.1, 0.45, 1.18, 1.3) } },

  /* ------------------------------------------------------------------ synth */
  { id: 'synth-fat-saw', name: 'Fat Saw', type: 'synth', tags: ['analog', 'lead'], params: { level: 0.72, osc: osc('sawtooth', 3, 16, { sub: 0.3 }), env: env(0.006, 0.45, 0.7, 0.25), filter: filter(3800, 1.4, 0.5, 0.35), vibrato: vibrato(5.5, 0.05, 0.25) } },
  { id: 'synth-supersaw', name: 'Supersaw', type: 'synth', tags: ['trance', 'wide'], params: { level: 0.66, osc: osc('sawtooth', 4, 26, { sub: 0.15 }), env: env(0.02, 0.8, 0.78, 0.6), filter: filter(6200, 0.9, 0.25, 0.5), vibrato: vibrato(0.4, 0.03, 0.3) } },
  { id: 'synth-warm-pulse', name: 'Warm Pulse', type: 'synth', tags: ['analog', 'warm'], params: { level: 0.75, osc: osc('square', 2, 8, { sub: 0.45 }), env: env(0.01, 0.5, 0.6, 0.3), filter: filter(2100, 1.1, 0.35, 0.4), vibrato: vibrato(4.8, 0.04, 0.2) } },
  { id: 'synth-sync-lead', name: 'Sync Lead', type: 'synth', tags: ['lead', 'bright'], params: { level: 0.68, osc: osc('square', 1, 0, { sub: 0.1 }), env: env(0.004, 0.3, 0.72, 0.2), filter: filter(5200, 2.6, 0.7, 0.22), vibrato: vibrato(6.4, 0.08, 0.15) } },
  { id: 'synth-pluck', name: 'Pluck', type: 'synth', tags: ['pluck', 'pop'], params: { level: 0.72, osc: osc('sawtooth', 2, 10, { sub: 0.2 }), env: env(0.002, 0.28, 0.05, 0.2), filter: filter(3200, 1.6, 0.7, 0.16), vibrato: vibrato(5, 0.02, 0.2) } },
  { id: 'synth-reese', name: 'Reese', type: 'synth', tags: ['bass', 'dark'], params: { level: 0.78, osc: osc('sawtooth', 2, 34, { sub: 0.6 }), env: env(0.01, 0.8, 0.85, 0.3), filter: filter(720, 1.9, 0.3, 0.6), vibrato: vibrato(0.2, 0.06, 0.3) } },

  /* --------------------------------------------------------------------- fm */
  { id: 'fm-dx-bell', name: 'DX Bell', type: 'fm', tags: ['bell', 'fm'], params: { level: 0.62, fm: fm(3.01, 2.2, 1.1, 0.1), env: env(0.002, 1.8, 0.06, 1.2), filter: filter(12000, 0.3, 0.05, 0.8) } },
  { id: 'fm-bass', name: 'FM Bass', type: 'fm', tags: ['bass', 'fm'], params: { level: 0.82, fm: fm(1, 3.2, 0.3), env: env(0.003, 0.35, 0.55, 0.18), filter: filter(1400, 0.8, 0.45, 0.2, 0.2) } },
  { id: 'fm-brass', name: 'FM Brass', type: 'fm', tags: ['brass', 'fm'], params: { level: 0.72, fm: fm(2, 3.6, 0.5), env: env(0.06, 0.5, 0.72, 0.35), filter: filter(3600, 0.9, 0.4, 0.4), vibrato: vibrato(4.5, 0.05, 0.3) } },
  { id: 'fm-pluck', name: 'FM Pluck', type: 'fm', tags: ['pluck', 'fm'], params: { level: 0.72, fm: fm(4, 2.4, 0.16), env: env(0.002, 0.3, 0.08, 0.25), filter: filter(5200, 1, 0.35, 0.2) } },
  { id: 'fm-glass-pad', name: 'Glass Pad', type: 'fm', tags: ['pad', 'fm'], params: { level: 0.6, fm: fm(5.01, 1.1, 0.9), env: env(0.9, 2.4, 0.75, 2.6), filter: filter(6800, 0.5, 0.2, 1.4), vibrato: vibrato(0.4, 0.05, 0.5) } },
  { id: 'fm-metallic', name: 'Metallic Lead', type: 'fm', tags: ['lead', 'industrial'], params: { level: 0.64, fm: fm(6.3, 4.2, 0.45, 0.2), env: env(0.003, 0.55, 0.6, 0.3), filter: filter(7400, 1.6, 0.4, 0.3), vibrato: vibrato(6.8, 0.07, 0.2) } },

  /* ----------------------------------------------------------------- sampler */
  { id: 'sampler-clean', name: 'One Shot', type: 'sampler', tags: ['sample'], params: { sampler: { start: 0, reverse: false, loop: false, pitch: 0, gain: 1 }, env: env(0.002, 0.2, 1, 0.15) } },
  { id: 'sampler-pitched', name: 'Pitched Loop', type: 'sampler', tags: ['sample', 'loop'], params: { sampler: { start: 0, reverse: false, loop: true, pitch: 0, gain: 1 }, env: env(0.004, 0.3, 1, 0.3) } },
  { id: 'sampler-reverse', name: 'Reverse Swell', type: 'sampler', tags: ['sample', 'reverse'], params: { sampler: { start: 0, reverse: true, loop: false, pitch: 0, gain: 1 }, env: env(0.4, 0.5, 0.9, 0.6) } },
  { id: 'sampler-crushed', name: 'Crushed Loop', type: 'sampler', tags: ['sample', 'lofi'], params: { sampler: { start: 0, reverse: false, loop: true, pitch: -12, gain: 0.9 }, env: env(0.003, 0.4, 1, 0.25), filter: filter(2600, 0.9, 0.2, 0.4) } },

  /* ---------------------------------------------------------------- strings */
  { id: 'strings-violin', name: 'Violin Section', type: 'strings', tags: ['orchestral', 'warm'], params: { level: 0.68, osc: osc('sawtooth', 3, 7), env: env(0.28, 0.8, 0.8, 0.8), filter: filter(3400, 0.6, 0.18, 0.6), vibrato: vibrato(5.6, 0.13, 0.3) } },
  { id: 'strings-cello', name: 'Cello', type: 'strings', tags: ['orchestral', 'low'], params: { level: 0.72, osc: osc('sawtooth', 2, 5, { sub: 0.35 }), env: env(0.3, 1, 0.78, 1), filter: filter(2000, 0.7, 0.2, 0.7), vibrato: vibrato(4.9, 0.16, 0.35) } },
  { id: 'strings-pizzicato', name: 'Pizzicato', type: 'strings', tags: ['orchestral', 'pluck'], params: { level: 0.74, osc: osc('sawtooth', 2, 4), env: env(0.003, 0.28, 0.04, 0.3), filter: filter(2600, 1.1, 0.5, 0.18), vibrato: vibrato(5, 0.01, 0.2) } },
  { id: 'strings-chamber', name: 'Chamber', type: 'strings', tags: ['orchestral', 'intimate'], params: { level: 0.7, osc: osc('sawtooth', 3, 4), env: env(0.22, 0.7, 0.82, 0.75), filter: filter(4200, 0.5, 0.15, 0.5), vibrato: vibrato(5.2, 0.09, 0.28) } },
  { id: 'strings-tremolo', name: 'Tremolo', type: 'strings', tags: ['orchestral', 'tension'], params: { level: 0.62, osc: osc('sawtooth', 3, 12), env: env(0.4, 1.2, 0.85, 1.2), filter: filter(3100, 0.8, 0.25, 0.8), vibrato: vibrato(11, 0.25, 0.1) } },
  { id: 'strings-cinematic', name: 'Cinematic Strings', type: 'strings', tags: ['cinematic', 'epic'], params: { level: 0.65, osc: osc('sawtooth', 4, 16), env: env(0.55, 1.5, 0.88, 1.8), filter: filter(5200, 0.6, 0.2, 1), vibrato: vibrato(4.4, 0.12, 0.45) } },

  /* -------------------------------------------------------------------- pad */
  { id: 'pad-warm', name: 'Warm Pad', type: 'pad', tags: ['warm', 'ambient'], params: { level: 0.62, osc: osc('sawtooth', 3, 14, { sub: 0.2 }), env: env(1.1, 1.8, 0.9, 2.2), filter: filter(1900, 0.8, 0.25, 1), vibrato: vibrato(0.3, 0.05, 0.5) } },
  { id: 'pad-airy', name: 'Airy Pad', type: 'pad', tags: ['air', 'ambient'], params: { level: 0.58, osc: osc('triangle', 3, 20, { noise: 0.12 }), env: env(1.4, 2.4, 0.86, 3), filter: filter(4200, 0.5, 0.18, 1.4), vibrato: vibrato(0.25, 0.06, 0.6) } },
  { id: 'pad-choir', name: 'Choir Pad', type: 'pad', tags: ['vocal', 'cinematic'], params: { level: 0.6, osc: osc('sawtooth', 3, 9, { noise: 0.05 }), env: env(1.6, 2.6, 0.88, 2.8), filter: filter(2600, 1.1, 0.2, 1.6), vibrato: vibrato(4.2, 0.08, 0.8) } },
  { id: 'pad-dark-drone', name: 'Dark Drone', type: 'pad', tags: ['dark', 'drone'], params: { level: 0.66, osc: osc('sawtooth', 2, 8, { sub: 0.5 }), env: env(2, 3, 0.92, 3.4), filter: filter(780, 1.4, 0.1, 2), vibrato: vibrato(0.18, 0.04, 0.8) } },
  { id: 'pad-shimmer', name: 'Shimmer', type: 'pad', tags: ['bright', 'ambient'], params: { level: 0.54, osc: osc('triangle', 3, 24, { noise: 0.1 }), env: env(1.8, 3, 0.8, 3.6), filter: filter(7400, 0.4, 0.3, 1.8), vibrato: vibrato(0.4, 0.1, 0.7) } },
  { id: 'pad-ambient', name: 'Ambient Wash', type: 'pad', tags: ['ambient', 'texture'], params: { level: 0.5, osc: osc('sine', 3, 30, { noise: 0.18 }), env: env(2.4, 3.4, 0.85, 4), filter: filter(3400, 0.6, 0.15, 2.2), vibrato: vibrato(0.15, 0.08, 1) } },
];

export const PRESET_BY_ID = new Map(PRESETS.map((preset) => [preset.id, preset]));

export function presetsFor(type) {
  return PRESETS.filter((preset) => preset.type === type);
}

export function defaultPreset(type) {
  return PRESETS.find((preset) => preset.type === type) || PRESETS.find((preset) => preset.type === 'synth') || PRESETS[0];
}

/** Deep-merge a preset over the family defaults so older projects stay valid. */
export function instrumentParams(type, presetId) {
  const base = defaultParams(type);
  const preset = presetId ? PRESET_BY_ID.get(presetId) : null;
  if (!preset || preset.type !== type) return base;
  return mergeParams(base, preset.params);
}

export function mergeParams(base, patch) {
  const out = { ...base };
  for (const [key, value] of Object.entries(patch || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object') {
      out[key] = { ...base[key], ...value };
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** GM drum map used by the step sequencer and MIDI import. */
export const DRUM_MAP = [
  { pitch: 36, key: 'kick', name: 'Kick' },
  { pitch: 38, key: 'snare', name: 'Snare' },
  { pitch: 39, key: 'clap', name: 'Clap' },
  { pitch: 42, key: 'closedHat', name: 'Closed hat' },
  { pitch: 46, key: 'openHat', name: 'Open hat' },
  { pitch: 37, key: 'rim', name: 'Rim' },
  { pitch: 41, key: 'tomLow', name: 'Tom low' },
  { pitch: 43, key: 'tomMid', name: 'Tom mid' },
  { pitch: 45, key: 'tomHigh', name: 'Tom high' },
  { pitch: 49, key: 'crash', name: 'Crash' },
  { pitch: 70, key: 'shaker', name: 'Shaker' },
];

export const DRUM_ROW_BY_PITCH = new Map(DRUM_MAP.map((row) => [row.pitch, row]));

export const PRESET_COUNT = PRESETS.length;
