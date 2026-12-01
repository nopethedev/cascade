/* Cascade Music Studio — Standard MIDI File import/export.
 *
 * Used by the editor (drag a .mid into the project), the download route and
 * the MCP tools. The importer keeps tempo, track names and program changes,
 * pairs note-on/note-off events per channel and pitch, and ignores controller
 * data that has no equivalent in the project model. */

import { eventsBetween, projectEndBeat, secondsPerBeat, trackById } from './schema.mjs';
import { uid } from './schema.mjs';

const NOTE_ON = 0x90;
const NOTE_OFF = 0x80;

function readVarInt(view, offset) {
  let value = 0;
  let byte = 0;
  let cursor = offset;
  do {
    byte = view.getUint8(cursor);
    cursor += 1;
    value = (value << 7) | (byte & 0x7f);
  } while (byte & 0x80 && cursor < view.byteLength);
  return { value, offset: cursor };
}

function writeVarInt(value) {
  let v = Math.max(0, Math.round(value));
  const bytes = [v & 0x7f];
  v >>= 7;
  while (v > 0) {
    bytes.unshift((v & 0x7f) | 0x80);
    v >>= 7;
  }
  return bytes;
}

export function parseMidi(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.byteLength < 14) throw new Error('Not a MIDI file');
  const header = String.fromCharCode(data[0], data[1], data[2], data[3]);
  if (header !== 'MThd') throw new Error('Missing MIDI header');
  const headerLength = view.getUint32(4);
  const format = view.getUint16(8);
  const trackCount = Math.min(128, view.getUint16(10));
  const ppq = Math.max(1, view.getUint16(12) || 480);
  let offset = 8 + headerLength;
  const tracks = [];
  const tempos = [];
  for (let t = 0; t < trackCount && offset + 8 <= data.byteLength; t += 1) {
    if (String.fromCharCode(data[offset], data[offset + 1], data[offset + 2], data[offset + 3]) !== 'MTrk') break;
    const length = view.getUint32(offset + 4);
    const end = Math.min(data.byteLength, offset + 8 + length);
    let cursor = offset + 8;
    let tick = 0;
    let status = 0;
    let name = '';
    let program = 0;
    let channel = 0;
    const open = new Map();
    const notes = [];
    while (cursor < end) {
      const delta = readVarInt(view, cursor);
      tick += delta.value;
      cursor = delta.offset;
      if (cursor >= end) break;
      const first = view.getUint8(cursor);
      let byte;
      if (first >= 0x80) {
        byte = first;
        cursor += 1;
        if (byte < 0xf0) status = byte;
      } else {
        if (!status) throw new Error('MIDI event without status');
        byte = status;
      }
      const type = byte & 0xf0;
      const ch = byte & 0x0f;
      if (type === NOTE_ON || type === NOTE_OFF) {
        const pitch = view.getUint8(cursor);
        const velocity = view.getUint8(cursor + 1);
        cursor += 2;
        channel = ch;
        const key = `${ch}:${pitch}`;
        const isOn = type === NOTE_ON && velocity > 0;
        if (isOn) {
          if (!open.has(key)) open.set(key, []);
          open.get(key).push({ tick, velocity });
        } else if (open.has(key) && open.get(key).length) {
          const start = open.get(key).shift();
          notes.push({
            pitch,
            start: start.tick / ppq,
            duration: Math.max(1 / ppq, (tick - start.tick) / ppq),
            velocity: Math.max(0.02, Math.min(1, start.velocity / 127)),
            channel: ch,
            program,
          });
        }
      } else if (type === 0xc0) {
        program = view.getUint8(cursor);
        channel = ch;
        cursor += 1;
      } else if (type === 0xd0) {
        cursor += 1;
      } else if (type === 0xb0) {
        cursor += 2;
      } else if (type === 0xe0) {
        cursor += 2;
      } else if (byte === 0xff) {
        const metaType = view.getUint8(cursor);
        const len = readVarInt(view, cursor + 1);
        const start = len.offset;
        if (metaType === 0x03) {
          let text = '';
          for (let i = 0; i < len.value; i += 1) text += String.fromCharCode(view.getUint8(start + i));
          name = text.trim();
        } else if (metaType === 0x51 && len.value === 3) {
          const micros = (view.getUint8(start) << 16) | (view.getUint8(start + 1) << 8) | view.getUint8(start + 2);
          tempos.push({ tick, bpm: Math.round((60000000 / micros) * 100) / 100 });
        }
        cursor = start + len.value;
      } else if (byte === 0xf0 || byte === 0xf7) {
        const len = readVarInt(view, cursor);
        cursor = len.offset + len.value;
      } else if (byte === 0xf8 || byte === 0xfa || byte === 0xfb || byte === 0xfc || byte === 0xfe) {
        // realtime message: no data
      } else {
        throw new Error(`Unsupported MIDI event 0x${byte.toString(16)}`);
      }
    }
    // Close dangling notes at the end of the track.
    const lastTick = Math.max(tick, 1);
    for (const list of open.values()) {
      for (const start of list) {
        notes.push({
          pitch: 0,
          start: start.tick / ppq,
          duration: Math.max(1 / ppq, (lastTick - start.tick) / ppq),
          velocity: 0.7,
          channel,
          program,
        });
      }
    }
    tracks.push({ name: name || `Track ${t + 1}`, channel, program, notes: notes.sort((a, b) => a.start - b.start) });
    offset = end;
  }
  return { format, ppq, tracks, tempos };
}

/* ------------------------------------------------------------------------- */
/* Export                                                                    */
/* ------------------------------------------------------------------------- */

const PROGRAM_BY_TYPE = { piano: 0, epiano: 4, guitar: 24, bass: 33, drums: 0, synth: 81, fm: 81, sampler: 0, strings: 48, pad: 89 };

function buildTrackEvents(notes, channel, name, program) {
  const events = [];
  let lastTick = 0;
  for (const note of notes) {
    const start = Math.max(0, Math.round(note.start * 480));
    const end = Math.max(start + 1, Math.round((note.start + note.duration) * 480));
    events.push({ tick: start, order: 1, data: [0x90 | channel, Math.round(note.pitch), Math.round(Math.min(1, Math.max(0.02, note.velocity)) * 127)] });
    events.push({ tick: end, order: 0, data: [0x80 | channel, Math.round(note.pitch), 64] });
    lastTick = Math.max(lastTick, end);
  }
  if (program >= 0) events.push({ tick: 0, order: -1, data: [0xc0 | channel, Math.min(127, Math.round(program))] });
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const bytes = [];
  // Track name
  const nameBytes = [...String(name || 'Track').slice(0, 64)].map((ch) => ch.charCodeAt(0) & 0xff);
  bytes.push(...writeVarInt(0), 0xff, 0x03, ...writeVarInt(nameBytes.length), ...nameBytes);
  let previous = 0;
  let running = -1;
  for (const event of events) {
    bytes.push(...writeVarInt(event.tick - previous));
    previous = event.tick;
    const status = event.data[0];
    if (status === running) bytes.push(...event.data.slice(1));
    else {
      bytes.push(status, ...event.data.slice(1));
      running = status;
    }
  }
  bytes.push(...writeVarInt(Math.max(1, lastTick - previous + 1)), 0xff, 0x2f, 0x00);
  return bytes;
}

export function exportMidi(project) {
  const ppq = 480;
  const endBeat = projectEndBeat(project);
  const events = eventsBetween(project, 0, endBeat + 0.001, { ignoreMix: true });
  const byTrack = new Map();
  for (const event of events) {
    if (event.kind !== 'note') continue;
    if (!byTrack.has(event.trackId)) byTrack.set(event.trackId, []);
    byTrack.get(event.trackId).push(event);
  }
  const tracks = [];
  const tempo = Math.round(60000000 / Math.max(20, Math.min(999, project.bpm)));
  const conductor = [];
  conductor.push(...writeVarInt(0), 0xff, 0x03, ...writeVarInt(project.name.length), ...[...project.name].map((ch) => ch.charCodeAt(0) & 0xff));
  conductor.push(...writeVarInt(0), 0xff, 0x51, 0x03, (tempo >> 16) & 0xff, (tempo >> 8) & 0xff, tempo & 0xff);
  conductor.push(...writeVarInt(0), 0xff, 0x58, 0x04, project.timeSignature[0], Math.round(Math.log2(project.timeSignature[1])), 24, 8);
  conductor.push(...writeVarInt(0), 0xff, 0x2f, 0x00);
  tracks.push(conductor);
  let channelIndex = 0;
  for (const [trackId, notes] of byTrack) {
    const track = trackById(project, trackId);
    const instrument = project.instruments.find((ins) => ins.id === track?.instrumentId);
    const channel = instrument?.type === 'drums' ? 9 : channelIndex >= 9 ? channelIndex + 1 : channelIndex;
    channelIndex += 1;
    const program = PROGRAM_BY_TYPE[instrument?.type] ?? 0;
    tracks.push(buildTrackEvents(notes, Math.min(15, channel), track?.name || 'Track', program));
  }
  const header = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, (tracks.length >> 8) & 0xff, tracks.length & 0xff, (ppq >> 8) & 0xff, ppq & 0xff];
  const out = [...header];
  for (const track of tracks) {
    out.push(0x4d, 0x54, 0x72, 0x6b, (track.length >> 24) & 0xff, (track.length >> 16) & 0xff, (track.length >> 8) & 0xff, track.length & 0xff, ...track);
  }
  return new Uint8Array(out);
}

/* ------------------------------------------------------------------------- */
/* Import into the project model                                             */
/* ------------------------------------------------------------------------- */

export function importMidiIntoProject(project, bytes, options = {}) {
  const midi = parseMidi(bytes);
  const mode = options.mode === 'merge' ? 'merge' : 'merge';
  const target = project;
  target.assets = target.assets || [];
  const tempo = midi.tempos[0]?.bpm;
  if (tempo && options.keepTempo !== false) target.bpm = Math.max(20, Math.min(999, tempo));

  const colors = ['#f97316', '#22d3ee', '#a78bfa', '#34d399', '#f472b6', '#fbbf24', '#60a5fa', '#fb7185'];
  const instrumentFor = (track) => {
    if (track.channel === 9) {
      target.instruments.push({ id: uid('ins'), name: track.name || 'Drums', type: 'drums', presetId: 'drums-acoustic', params: {} });
      return target.instruments[target.instruments.length - 1];
    }
    const type = track.program >= 32 && track.program < 40 ? 'bass' : track.program >= 24 && track.program < 32 ? 'guitar' : track.program >= 48 && track.program < 56 ? 'strings' : 'piano';
    const presetId = type === 'bass' ? 'bass-finger' : type === 'guitar' ? 'guitar-clean' : type === 'strings' ? 'strings-violin' : 'piano-grand';
    target.instruments.push({ id: uid('ins'), name: track.name || 'MIDI', type, presetId, params: {} });
    return target.instruments[target.instruments.length - 1];
  };

  const addedTracks = [];
  for (const midiTrack of midi.tracks) {
    if (!midiTrack.notes.length) continue;
    const instrument = instrumentFor(midiTrack);
    const trackId = uid('trk');
    const track = {
      id: trackId,
      name: midiTrack.name || instrument.name,
      type: 'instrument',
      instrumentId: instrument.id,
      color: colors[target.tracks.length % colors.length],
      height: 58,
    };
    target.tracks.push(track);
    const notes = midiTrack.notes.map((note) => ({
      id: uid('n'),
      pitch: Math.max(0, Math.min(127, note.pitch)),
      start: Math.round(note.start * 10000) / 10000,
      duration: Math.max(0.0625, Math.round(note.duration * 10000) / 10000),
      velocity: Math.max(0.05, Math.min(1, note.velocity)),
    }));
    const trackEnd = notes.reduce((max, note) => Math.max(max, note.start + note.duration), 4);
    const bars = Math.max(1, Math.ceil(trackEnd / 4));
    const pattern = { id: uid('pat'), trackId, name: `${track.name} MIDI`, length: bars * 4, notes };
    target.patterns.push(pattern);
    target.clips.push({ id: uid('clip'), trackId, patternId: pattern.id, start: 0, length: bars * 4 });
    addedTracks.push({ trackId, patternId: pattern.id, name: track.name, notes: notes.length, bars });
    if (!target.mixer) target.mixer = { channels: {} };
    target.mixer.channels[trackId] = { gain: 0.8, pan: 0, mute: false, solo: false, sends: { reverb: 0.12, delay: 0 }, effects: [] };
  }
  void mode;
  return { ok: true, bpm: target.bpm, tracks: addedTracks, tempos: midi.tempos };
}

export const MIDI_PPQ = 480;
export { extractMidiNotes };

function extractMidiNotes(bytes) {
  return parseMidi(bytes).tracks;
}
