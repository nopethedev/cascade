/* Cascade Music Studio — effect registry.
 *
 * Every effect here is implemented by the shared audio engine
 * (public/music/engine.mjs) with Web Audio nodes that also exist in the
 * Node renderer, so the browser preview, browser export and server render
 * agree. Dynamic processors (compressor, limiter, gate) use static transfer
 * curves: real gain reduction, without attack/release controls that would be
 * decorative in an offline renderer. */

export const EFFECT_TYPES = [
  {
    type: 'eq',
    name: 'Parametric EQ',
    short: 'EQ',
    description: 'Four-band parametric EQ with low/high shelves and two peaking bands.',
    params: [
      { key: 'lowGain', label: 'Low', min: -18, max: 18, step: 0.1, def: 0, unit: 'dB' },
      { key: 'lowFreq', label: 'Low freq', min: 30, max: 800, step: 1, def: 120, unit: 'Hz', log: true },
      { key: 'midFreq', label: 'Mid freq', min: 120, max: 8000, step: 1, def: 900, unit: 'Hz', log: true },
      { key: 'midGain', label: 'Mid', min: -18, max: 18, step: 0.1, def: 0, unit: 'dB' },
      { key: 'midQ', label: 'Mid Q', min: 0.2, max: 12, step: 0.1, def: 0.9 },
      { key: 'highGain', label: 'High', min: -18, max: 18, step: 0.1, def: 0, unit: 'dB' },
      { key: 'highFreq', label: 'High freq', min: 2000, max: 16000, step: 10, def: 7000, unit: 'Hz', log: true },
    ],
    automate: ['lowGain', 'midGain', 'midFreq', 'highGain'],
  },
  {
    type: 'compressor',
    name: 'Compressor',
    short: 'COMP',
    description: 'Static soft-knee compression that reduces peaks and lifts quiet detail.',
    params: [
      { key: 'threshold', label: 'Threshold', min: -60, max: 0, step: 0.5, def: -22, unit: 'dB' },
      { key: 'ratio', label: 'Ratio', min: 1, max: 20, step: 0.1, def: 4 },
      { key: 'knee', label: 'Knee', min: 0, max: 40, step: 1, def: 12, unit: 'dB' },
      { key: 'makeup', label: 'Makeup', min: 0, max: 24, step: 0.5, def: 4, unit: 'dB' },
    ],
    automate: ['makeup'],
  },
  {
    type: 'limiter',
    name: 'Limiter',
    short: 'LIMIT',
    description: 'Brick-wall output ceiling with a short soft knee.',
    params: [
      { key: 'ceiling', label: 'Ceiling', min: -12, max: 0, step: 0.1, def: -0.6, unit: 'dB' },
    ],
    automate: [],
  },
  {
    type: 'reverb',
    name: 'Reverb',
    short: 'VERB',
    description: 'Feedback-delay-network room with damping and pre-delay.',
    params: [
      { key: 'size', label: 'Size', min: 0.15, max: 2.5, step: 0.01, def: 1 },
      { key: 'decay', label: 'Decay', min: 0.1, max: 0.92, step: 0.01, def: 0.72 },
      { key: 'damping', label: 'Damping', min: 0, max: 1, step: 0.01, def: 0.45 },
      { key: 'mix', label: 'Mix', min: 0, max: 1, step: 0.01, def: 0.32 },
      { key: 'preDelay', label: 'Pre-delay', min: 0, max: 0.2, step: 0.001, def: 0.02, unit: 's' },
    ],
    automate: ['mix', 'damping'],
  },
  {
    type: 'delay',
    name: 'Delay',
    short: 'DLY',
    description: 'Tempo-synced echo with damped feedback.',
    params: [
      { key: 'sync', label: 'Tempo sync', type: 'boolean', def: 1 },
      { key: 'timeBeats', label: 'Time', min: 0.03125, max: 4, step: 0.03125, def: 0.5, unit: 'beats' },
      { key: 'time', label: 'Time (free)', min: 0.01, max: 2, step: 0.001, def: 0.375, unit: 's' },
      { key: 'feedback', label: 'Feedback', min: 0, max: 0.92, step: 0.01, def: 0.34 },
      { key: 'tone', label: 'Tone', min: 300, max: 16000, step: 10, def: 4200, unit: 'Hz', log: true },
      { key: 'mix', label: 'Mix', min: 0, max: 1, step: 0.01, def: 0.28 },
    ],
    automate: ['feedback', 'mix', 'tone'],
  },
  {
    type: 'distortion',
    name: 'Distortion',
    short: 'DIST',
    description: 'Tanh saturation with a tone filter and dry/wet control.',
    params: [
      { key: 'drive', label: 'Drive', min: 1, max: 60, step: 0.1, def: 10 },
      { key: 'tone', label: 'Tone', min: 400, max: 16000, step: 10, def: 4200, unit: 'Hz', log: true },
      { key: 'mix', label: 'Mix', min: 0, max: 1, step: 0.01, def: 1 },
    ],
    automate: ['drive', 'mix'],
  },
  {
    type: 'chorus',
    name: 'Chorus',
    short: 'CHOR',
    description: 'Modulated short delay with stereo spread.',
    params: [
      { key: 'rate', label: 'Rate', min: 0.05, max: 8, step: 0.01, def: 0.7, unit: 'Hz' },
      { key: 'depth', label: 'Depth', min: 0, max: 1, step: 0.01, def: 0.45 },
      { key: 'mix', label: 'Mix', min: 0, max: 1, step: 0.01, def: 0.4 },
      { key: 'spread', label: 'Spread', min: 0, max: 1, step: 0.01, def: 0.6 },
    ],
    automate: ['rate', 'depth', 'mix'],
  },
  {
    type: 'phaser',
    name: 'Phaser',
    short: 'PHSR',
    description: 'Four swept all-pass stages with feedback.',
    params: [
      { key: 'rate', label: 'Rate', min: 0.05, max: 8, step: 0.01, def: 0.35, unit: 'Hz' },
      { key: 'depth', label: 'Depth', min: 0, max: 1, step: 0.01, def: 0.6 },
      { key: 'feedback', label: 'Feedback', min: 0, max: 0.9, step: 0.01, def: 0.25 },
      { key: 'mix', label: 'Mix', min: 0, max: 1, step: 0.01, def: 0.5 },
    ],
    automate: ['rate', 'depth', 'mix'],
  },
  {
    type: 'flanger',
    name: 'Flanger',
    short: 'FLNG',
    description: 'Comb-filter sweep with feedback.',
    params: [
      { key: 'rate', label: 'Rate', min: 0.05, max: 8, step: 0.01, def: 0.22, unit: 'Hz' },
      { key: 'depth', label: 'Depth', min: 0, max: 1, step: 0.01, def: 0.55 },
      { key: 'feedback', label: 'Feedback', min: 0, max: 0.9, step: 0.01, def: 0.35 },
      { key: 'mix', label: 'Mix', min: 0, max: 1, step: 0.01, def: 0.5 },
    ],
    automate: ['rate', 'depth', 'mix'],
  },
  {
    type: 'lowpass',
    name: 'Low-pass',
    short: 'LP',
    description: 'Resonant low-pass filter.',
    params: [
      { key: 'freq', label: 'Cutoff', min: 40, max: 20000, step: 1, def: 9000, unit: 'Hz', log: true },
      { key: 'q', label: 'Resonance', min: 0.1, max: 18, step: 0.1, def: 0.7 },
    ],
    automate: ['freq'],
  },
  {
    type: 'highpass',
    name: 'High-pass',
    short: 'HP',
    description: 'Resonant high-pass filter for removing rumble.',
    params: [
      { key: 'freq', label: 'Cutoff', min: 20, max: 8000, step: 1, def: 90, unit: 'Hz', log: true },
      { key: 'q', label: 'Resonance', min: 0.1, max: 18, step: 0.1, def: 0.7 },
    ],
    automate: ['freq'],
  },
  {
    type: 'widener',
    name: 'Stereo widener',
    short: 'WIDE',
    description: 'Mid/side width with a short side delay.',
    params: [
      { key: 'width', label: 'Width', min: 0, max: 2, step: 0.01, def: 1.3 },
      { key: 'delay', label: 'Side delay', min: 0, max: 0.03, step: 0.0005, def: 0.008, unit: 's' },
    ],
    automate: ['width'],
  },
  {
    type: 'gate',
    name: 'Noise gate',
    short: 'GATE',
    description: 'Static gate that mutes signal below the threshold.',
    params: [
      { key: 'threshold', label: 'Threshold', min: -80, max: -10, step: 0.5, def: -46, unit: 'dB' },
      { key: 'floor', label: 'Floor', min: 0, max: 0.5, step: 0.005, def: 0 },
    ],
    automate: ['threshold'],
  },
];

export const EFFECT_BY_TYPE = new Map(EFFECT_TYPES.map((fx) => [fx.type, fx]));

export function effectDefinition(type) {
  return EFFECT_BY_TYPE.get(String(type)) || null;
}

export function effectDefaults(type) {
  const def = effectDefinition(type);
  if (!def) return {};
  const params = {};
  for (const p of def.params) params[p.key] = p.def;
  return params;
}

export function effectParam(type, key) {
  return effectDefinition(type)?.params.find((p) => p.key === key) || null;
}

export function normalizeEffect(input, index = 0) {
  const def = effectDefinition(input?.type);
  if (!def) return null;
  const params = effectDefaults(def.type);
  for (const p of def.params) {
    const raw = input?.params?.[p.key];
    if (p.type === 'boolean') {
      params[p.key] = raw === undefined ? !!p.def : !!raw;
      continue;
    }
    const n = Number(raw);
    params[p.key] = Number.isFinite(n) ? Math.max(p.min, Math.min(p.max, n)) : p.def;
  }
  return {
    id: String(input?.id || `fx-${index}-${Math.random().toString(36).slice(2, 8)}`).slice(0, 64),
    type: def.type,
    enabled: input?.enabled !== false,
    params,
  };
}

export function defaultEffectChain(kind = 'channel') {
  if (kind === 'master') return [normalizeEffect({ id: 'master-limiter', type: 'limiter', params: { ceiling: -0.6 } })];
  if (kind === 'reverb') return [normalizeEffect({ id: 'return-reverb', type: 'reverb', params: { size: 1.15, decay: 0.76, damping: 0.4, mix: 1, preDelay: 0.02 } })];
  if (kind === 'delay') return [normalizeEffect({ id: 'return-delay', type: 'delay', params: { sync: 1, timeBeats: 0.75, feedback: 0.32, tone: 3800, mix: 1 } })];
  return [];
}
