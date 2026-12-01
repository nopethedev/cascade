/* Cascade Music Studio — piano roll.
 *
 * Canvas editor for one pattern. Draw, move and resize notes with snap,
 * velocity editing in the lane at the bottom, scale highlighting and a
 * playhead that follows the transport. Static layers are cached and the
 * playhead is composited on top. */

import { midiNoteName, SCALES } from './theory.mjs';

const KEY_W = 48;
const RULER_H = 20;
const ROW_H = 16;
const VEL_H = 54;
const PITCH_MIN = 24;
const PITCH_MAX = 108;
const ROWS = PITCH_MAX - PITCH_MIN + 1;

const BLACK_KEYS = new Set([1, 3, 6, 8, 10]);

export class PianoRollView {
  constructor(options) {
    this.canvas = options.canvas;
    this.scroll = options.scroll;
    this.getPattern = options.getPattern;
    this.getProject = options.getProject;
    this.getSelection = options.getSelection || (() => new Set());
    this.getTool = options.getTool || (() => 'draw');
    this.getPlayhead = options.getPlayhead || (() => 0);
    this.canEdit = options.canEdit || (() => true);
    this.on = options;
    this.ppb = 28;
    this.cache = document.createElement('canvas');
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.drag = null;
    this.velocity = null;
    this.bind();
  }

  get pattern() {
    return this.getPattern();
  }

  bind() {
    this.canvas.addEventListener('pointerdown', (event) => this.pointerDown(event));
    this.canvas.addEventListener('pointermove', (event) => this.pointerMove(event));
    this.canvas.addEventListener('pointerup', (event) => this.pointerUp(event));
    this.canvas.addEventListener('contextmenu', (event) => {
      const hit = this.hit(event);
      if (!hit || !this.canEdit()) return;
      event.preventDefault();
      if (!this.getSelection().has(hit.note.id)) this.on.onSelect?.([hit.note.id]);
      this.on.onContextMenu?.(event, { type: 'notes', ids: [...this.getSelection()] });
    });
  }

  setZoom(value) {
    this.ppb = 28 * Math.max(0.4, Math.min(5, value || 1));
    this.render();
  }

  scrollToContent() {
    const pattern = this.pattern;
    if (!pattern?.notes?.length || !this.scroll) return;
    const pitches = pattern.notes.map((note) => note.pitch);
    const average = pitches.reduce((sum, pitch) => sum + pitch, 0) / pitches.length;
    const target = Math.max(0, (PITCH_MAX - average) * ROW_H - this.scroll.clientHeight / 2 + RULER_H);
    this.scroll.scrollTop = Math.min(this.scroll.scrollHeight - this.scroll.clientHeight, target);
  }

  totalRows() {
    return ROWS;
  }

  noteY(pitch) {
    return RULER_H + (PITCH_MAX - pitch) * ROW_H;
  }

  pitchAt(y) {
    return Math.max(PITCH_MIN, Math.min(PITCH_MAX, PITCH_MAX - Math.floor((y - RULER_H) / ROW_H)));
  }

  beatAt(x) {
    return Math.max(0, (x - KEY_W) / this.ppb);
  }

  xFor(beat) {
    return KEY_W + beat * this.ppb;
  }

  snapValue() {
    const project = this.getProject();
    return project.settings?.snap === false ? 0.0625 : Math.max(0.0625, Number(project.settings?.grid) || 0.25);
  }

  render() {
    const pattern = this.pattern;
    const project = this.getProject();
    if (!pattern) return;
    const zoom = project.settings?.zoom || 1;
    this.ppb = 28 * Math.max(0.4, Math.min(5, zoom));
    const width = Math.max(420, KEY_W + pattern.length * this.ppb + 40);
    const height = RULER_H + ROWS * ROW_H + VEL_H;
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    this.canvas.width = Math.ceil(width * this.dpr);
    this.canvas.height = Math.ceil(height * this.dpr);
    this.cache.width = Math.ceil(width * this.dpr);
    this.cache.height = Math.ceil(height * this.dpr);
    this.width = width;
    this.height = height;
    this.drawStatic();
    this.draw();
  }

  keyPitches() {
    const project = this.getProject();
    const key = project.settings?.key || 'A';
    const scale = project.settings?.scale || 'minor';
    const root = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'].indexOf(key);
    const intervals = new Set(SCALES[scale] || SCALES.minor);
    const inScale = new Set();
    for (let pitch = 0; pitch < 128; pitch += 1) {
      if (intervals.has((((pitch - root) % 12) + 12) % 12)) inScale.add(pitch);
    }
    return inScale;
  }

  drawStatic() {
    const pattern = this.pattern;
    if (!pattern) return;
    const ctx = this.cache.getContext('2d');
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    const ppb = this.ppb;
    const scalePitches = this.keyPitches();
    const project = this.getProject();
    const beatsPerBar = project.timeSignature[0] || 4;
    const grid = this.snapValue();

    // Pitch rows
    for (let pitch = PITCH_MAX; pitch >= PITCH_MIN; pitch -= 1) {
      const y = this.noteY(pitch);
      const black = BLACK_KEYS.has(((pitch % 12) + 12) % 12);
      ctx.fillStyle = black ? '#0c0e13' : '#11141a';
      if (scalePitches.has(pitch) && !black) ctx.fillStyle = '#141821';
      ctx.fillRect(KEY_W, y, this.width - KEY_W, ROW_H);
      ctx.strokeStyle = '#171b23';
      ctx.beginPath();
      ctx.moveTo(KEY_W, y + ROW_H - 0.5);
      ctx.lineTo(this.width, y + ROW_H - 0.5);
      ctx.stroke();
      if (pitch % 12 === 0) {
        ctx.fillStyle = '#2a3040';
        ctx.fillRect(KEY_W, y + ROW_H - 1, this.width - KEY_W, 1);
      }
    }

    // Keyboard column
    ctx.fillStyle = '#0b0c10';
    ctx.fillRect(0, RULER_H, KEY_W, ROWS * ROW_H);
    for (let pitch = PITCH_MAX; pitch >= PITCH_MIN; pitch -= 1) {
      const y = this.noteY(pitch);
      const black = BLACK_KEYS.has(((pitch % 12) + 12) % 12);
      ctx.fillStyle = black ? '#15171d' : '#d4d7de';
      ctx.fillRect(0, y, black ? 30 : KEY_W, ROW_H - 1);
      if (pitch % 12 === 0) {
        ctx.fillStyle = black ? '#939bab' : '#30343d';
        ctx.font = '8px ui-monospace, monospace';
        ctx.textBaseline = 'middle';
        ctx.fillText(midiNoteName(pitch), 34, y + ROW_H / 2);
      }
    }

    // Grid lines
    for (let beat = 0; beat <= pattern.length; beat += 0.25) {
      const x = this.xFor(beat);
      const major = Math.abs(beat - Math.round(beat)) < 1e-6 && Math.round(beat) % beatsPerBar === 0;
      const beatLine = Math.abs(beat - Math.round(beat)) < 1e-6;
      const gridLine = Math.abs((beat / grid) - Math.round(beat / grid)) < 1e-6;
      if (!major && !beatLine && !gridLine) continue;
      ctx.strokeStyle = major ? '#2d3444' : beatLine ? '#1e232d' : '#141820';
      ctx.beginPath();
      ctx.moveTo(x + 0.5, RULER_H);
      ctx.lineTo(x + 0.5, RULER_H + ROWS * ROW_H);
      ctx.stroke();
    }

    // Ruler
    ctx.fillStyle = '#111318';
    ctx.fillRect(0, 0, this.width, RULER_H);
    ctx.strokeStyle = '#252a36';
    ctx.beginPath();
    ctx.moveTo(0, RULER_H - 0.5);
    ctx.lineTo(this.width, RULER_H - 0.5);
    ctx.stroke();
    ctx.font = '9px ui-monospace, monospace';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#6b7383';
    ctx.fillText(pattern.name || 'Pattern', 5, RULER_H / 2);
    for (let beat = 0; beat <= pattern.length; beat += 1) {
      const x = this.xFor(beat);
      if (beat % beatsPerBar === 0) {
        ctx.fillStyle = '#6b7383';
        ctx.fillText(String(Math.floor(beat / beatsPerBar) + 1), x + 3, RULER_H / 2);
      } else {
        ctx.fillStyle = '#343b4a';
        ctx.fillRect(x, RULER_H - 5, 1, 5);
      }
    }
    ctx.fillStyle = '#343b4a';
    ctx.fillRect(KEY_W - 1, 0, 1, RULER_H + ROWS * ROW_H);

    // Velocity lane background
    const velTop = RULER_H + ROWS * ROW_H;
    ctx.fillStyle = '#0b0c10';
    ctx.fillRect(0, velTop, this.width, VEL_H);
    ctx.strokeStyle = '#252a36';
    ctx.beginPath();
    ctx.moveTo(0, velTop + 0.5);
    ctx.lineTo(this.width, velTop + 0.5);
    ctx.stroke();
    ctx.fillStyle = '#343b4a';
    ctx.font = '8px ui-monospace, monospace';
    ctx.fillText('VEL', 4, velTop + 10);

    // Velocity bars
    for (const note of pattern.notes) {
      const x = this.xFor(note.start);
      const w = Math.max(2, Math.min(8, note.duration * ppb));
      const h = Math.max(2, note.velocity * (VEL_H - 8));
      ctx.fillStyle = this.getSelection().has(note.id) ? '#22d3ee' : '#5d6675';
      ctx.fillRect(x, velTop + VEL_H - h - 2, w, h);
    }
  }

  draw() {
    const pattern = this.pattern;
    if (!pattern) return;
    const ctx = this.canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.drawImage(this.cache, 0, 0);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const ppb = this.ppb;
    const selected = this.getSelection();
    const playhead = this.getPlayhead();
    const preview = this.drag?.preview;
    const velocityPreview = this.velocity?.preview;

    for (const note of pattern.notes) {
      let start = note.start;
      let pitch = note.pitch;
      let duration = note.duration;
      let velocity = note.velocity;
      if (preview && preview.ids.has(note.id)) {
        start += preview.deltaBeat;
        pitch += preview.deltaPitch || 0;
        if (preview.mode === 'resize') duration = Math.max(preview.minDuration, duration + preview.deltaBeat);
      }
      if (velocityPreview && velocityPreview.ids.has(note.id)) velocity = velocityPreview.value;
      const x = this.xFor(Math.max(0, start));
      const y = this.noteY(Math.max(PITCH_MIN, Math.min(PITCH_MAX, pitch)));
      const w = Math.max(3, duration * ppb - 1);
      const h = ROW_H - 2;
      const isSelected = selected.has(note.id);
      const gradient = ctx.createLinearGradient(x, y, x, y + h);
      const alpha = 0.35 + velocity * 0.55;
      gradient.addColorStop(0, `rgba(245, 158, 11, ${Math.min(1, alpha + 0.2)})`);
      gradient.addColorStop(1, `rgba(217, 119, 6, ${alpha})`);
      ctx.fillStyle = gradient;
      rounded(ctx, x, y + 1, w, h, 3);
      ctx.fill();
      ctx.strokeStyle = isSelected ? '#e7e9ef' : 'rgba(0,0,0,0.5)';
      ctx.lineWidth = isSelected ? 1.4 : 1;
      rounded(ctx, x + 0.5, y + 1.5, Math.max(2, w - 1), h - 1, 3);
      ctx.stroke();
      if (w > 26) {
        ctx.fillStyle = 'rgba(10, 10, 14, 0.8)';
        ctx.font = '8px Inter, system-ui, sans-serif';
        ctx.textBaseline = 'middle';
        const label = midiNoteName(pitch);
        if (ctx.measureText(label).width < w - 6) ctx.fillText(label, x + 3, y + ROW_H / 2);
      }
    }

    // Velocity preview bars
    if (velocityPreview) {
      const velTop = RULER_H + ROWS * ROW_H;
      for (const note of pattern.notes) {
        if (!velocityPreview.ids.has(note.id)) continue;
        const x = this.xFor(note.start);
        const h = Math.max(2, velocityPreview.value * (VEL_H - 8));
        ctx.fillStyle = '#22d3ee';
        ctx.fillRect(x, velTop + VEL_H - h - 2, Math.max(2, Math.min(8, note.duration * ppb)), h);
      }
    }

    // Playhead
    if (playhead >= 0 && playhead <= pattern.length) {
      const x = this.xFor(playhead);
      ctx.strokeStyle = '#22d3ee';
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(x, RULER_H);
      ctx.lineTo(x, RULER_H + ROWS * ROW_H);
      ctx.stroke();
      ctx.fillStyle = '#22d3ee';
      ctx.beginPath();
      ctx.moveTo(x - 4, RULER_H);
      ctx.lineTo(x + 4, RULER_H);
      ctx.lineTo(x, RULER_H + 6);
      ctx.closePath();
      ctx.fill();
    }
  }

  hit(event) {
    const pattern = this.pattern;
    if (!pattern) return null;
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (x < KEY_W || y < RULER_H) return { kind: y < RULER_H ? 'ruler' : null, x, y, beat: this.beatAt(x) };
    if (y > RULER_H + ROWS * ROW_H) {
      // Velocity lane
      const beat = this.beatAt(x);
      const note = pattern.notes.find((item) => beat >= item.start && beat <= item.start + Math.max(0.0625, item.duration));
      return { kind: 'velocity', note, x, y, beat };
    }
    const pitch = this.pitchAt(y);
    const beat = this.beatAt(x);
    for (let i = pattern.notes.length - 1; i >= 0; i -= 1) {
      const note = pattern.notes[i];
      if (pitch !== note.pitch) continue;
      if (beat >= note.start - 0.01 && beat <= note.start + note.duration + 0.01) {
        return { kind: 'note', note, x, y, beat, pitch };
      }
    }
    return { kind: 'grid', x, y, beat, pitch };
  }

  pointerDown(event) {
    if (event.button === 2) return;
    const hit = this.hit(event);
    if (!hit) return;
    if (hit.kind === 'ruler') {
      const pattern = this.pattern;
      const snapped = Math.max(0, Math.min(pattern.length, Math.round(hit.beat / this.snapValue()) * this.snapValue()));
      this.on.onSeekLocal?.(snapped);
      return;
    }
    if (!this.canEdit()) {
      if (hit.kind === 'note') this.on.onSelect?.([hit.note.id]);
      return;
    }
    if (hit.kind === 'velocity' && hit.note) {
      const value = Math.max(0.05, Math.min(1, 1 - (hit.y - (RULER_H + ROWS * ROW_H)) / VEL_H));
      this.velocity = { ids: new Set([hit.note.id]), preview: value };
      this.canvas.setPointerCapture(event.pointerId);
      this.draw();
      return;
    }
    if (hit.kind === 'note') {
      const tool = this.getTool();
      if (tool === 'erase') {
        this.on.onDelete?.(hit.note.id);
        return;
      }
      const selected = new Set(this.getSelection());
      if (event.shiftKey) {
        if (selected.has(hit.note.id)) selected.delete(hit.note.id);
        else selected.add(hit.note.id);
      } else if (!selected.has(hit.note.id)) {
        selected.clear();
        selected.add(hit.note.id);
      }
      this.on.onSelect?.([...selected]);
      const edge = hit.beat > hit.note.start + hit.note.duration - 6 / this.ppb;
      this.drag = {
        mode: edge ? 'resize' : 'move',
        ids: new Set(selected),
        startX: hit.x,
        startY: hit.y,
        original: new Map(selected.has(hit.note.id) ? [[hit.note.id, { ...hit.note }]] : []),
        snapshot: new Map(),
        preview: { ids: new Set(selected), deltaBeat: 0, deltaPitch: 0, mode: edge ? 'resize' : 'move', minDuration: 0.0625 },
        moved: false,
      };
      for (const id of selected) {
        const note = this.pattern.notes.find((item) => item.id === id);
        if (note && !this.drag.snapshot.has(id)) this.drag.snapshot.set(id, { ...note });
      }
      this.canvas.setPointerCapture(event.pointerId);
      return;
    }
    if (hit.kind === 'grid') {
      if (this.getTool() !== 'draw') {
        this.on.onSelect?.([]);
        return;
      }
      const snap = this.snapValue();
      const start = Math.min(this.pattern.length - snap, Math.max(0, Math.floor(hit.beat / snap) * snap));
      const duration = Math.min(snap * 2, this.pattern.length - start);
      this.on.onAddNote?.({ pitch: hit.pitch, start, duration, velocity: 0.8 });
    }
  }

  pointerMove(event) {
    if (this.velocity) {
      const rect = this.canvas.getBoundingClientRect();
      const y = event.clientY - rect.top;
      const value = Math.max(0.05, Math.min(1, 1 - (y - (RULER_H + ROWS * ROW_H)) / VEL_H));
      this.velocity.preview = value;
      this.draw();
      return;
    }
    if (!this.drag) return;
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const snap = this.snapValue();
    const deltaBeatRaw = (x - this.drag.startX) / this.ppb;
    const deltaPitchRaw = -Math.round((y - this.drag.startY) / ROW_H);
    const deltaBeat = Math.round(deltaBeatRaw / snap) * snap;
    let minDelta = Infinity;
    for (const note of this.drag.snapshot.values()) minDelta = Math.min(minDelta, 0 - note.start);
    this.drag.preview.deltaBeat = Math.max(minDelta, deltaBeat);
    if (this.drag.preview.mode === 'move') this.drag.preview.deltaPitch = deltaPitchRaw;
    if (Math.abs(deltaBeatRaw) > 0.01 || Math.abs(deltaPitchRaw) > 0) this.drag.moved = true;
    this.draw();
  }

  pointerUp() {
    if (this.velocity) {
      const value = this.velocity.preview;
      const ids = [...this.velocity.ids];
      this.velocity = null;
      this.on.onSetVelocity?.(ids, value);
      return;
    }
    if (!this.drag) return;
    const drag = this.drag;
    this.drag = null;
    if (!drag.moved) {
      this.draw();
      return;
    }
    if (drag.preview.mode === 'resize') {
      this.on.onResizeNotes?.([...drag.ids], drag.preview.deltaBeat);
    } else {
      this.on.onMoveNotes?.([...drag.ids], drag.preview.deltaBeat, drag.preview.deltaPitch);
    }
  }

  frame() {
    if (!this.cache.width) return;
    this.draw();
    // Keep the playhead visible while the transport runs.
    const playhead = this.getPlayhead();
    if (playhead >= 0) {
      const x = this.xFor(playhead);
      const viewLeft = this.scroll.scrollLeft;
      const viewRight = viewLeft + this.scroll.clientWidth - KEY_W;
      if (x < viewLeft + KEY_W) this.scroll.scrollLeft = Math.max(0, x - KEY_W - 40);
      else if (x > viewRight) this.scroll.scrollLeft = x - this.scroll.clientWidth + 80;
    }
  }
}

function rounded(ctx, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}
