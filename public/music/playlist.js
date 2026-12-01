/* Cascade Music Studio — arrangement playlist.
 *
 * A canvas draws the ruler, lanes, clips and playhead; DOM track headers stay
 * aligned with the lanes. Static layers are cached so the animated playhead
 * costs one drawImage per frame even with a long arrangement. */

import { patternById, trackById } from './schema.mjs';

const RULER_H = 24;
const HEAD_W = 132;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Number(value) || 0));
}

export class PlaylistView {
  constructor(options) {
    this.canvas = options.canvas;
    this.scroll = options.scroll;
    this.heads = options.heads;
    this.getProject = options.getProject;
    this.getPlayhead = options.getPlayhead;
    this.canEdit = options.canEdit || (() => true);
    this.on = options;
    this.ppb = 30;
    this.cache = document.createElement('canvas');
    this.width = 800;
    this.height = 200;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.drag = null;
    this.bind();
  }

  get project() {
    return this.getProject();
  }

  bind() {
    this.canvas.addEventListener('pointerdown', (event) => this.pointerDown(event));
    this.canvas.addEventListener('pointermove', (event) => this.pointerMove(event));
    this.canvas.addEventListener('pointerup', (event) => this.pointerUp(event));
    this.canvas.addEventListener('pointercancel', () => { this.drag = null; this.render(); });
    this.canvas.addEventListener('dblclick', (event) => this.doubleClick(event));
    this.canvas.addEventListener('contextmenu', (event) => this.contextMenu(event));
    this.canvas.addEventListener('wheel', (event) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        this.on.onZoom?.(event.deltaY < 0 ? 1.2 : 1 / 1.2);
      }
    }, { passive: false });
    // The lane canvas owns the scrollbars; keep the track headers aligned and
    // let a wheel over the headers scroll the arrangement.
    this.scroll.addEventListener('scroll', () => {
      this.heads.scrollTop = this.scroll.scrollTop;
    }, { passive: true });
    this.heads.addEventListener('wheel', (event) => {
      this.scroll.scrollTop += event.deltaY;
      event.preventDefault();
    }, { passive: false });
  }

  laneTop(trackIndex) {
    let y = RULER_H;
    const tracks = this.project.tracks;
    for (let i = 0; i < trackIndex; i += 1) y += tracks[i]?.height || 58;
    return y;
  }

  trackAt(y) {
    const tracks = this.project.tracks;
    let cursor = RULER_H;
    for (const track of tracks) {
      const height = track.height || 58;
      if (y >= cursor && y < cursor + height) return { track, index: tracks.indexOf(track), top: cursor };
      cursor += height;
    }
    return null;
  }

  beatAt(x) {
    return Math.max(0, (x - 0) / this.ppb);
  }

  xFor(beat) {
    return beat * this.ppb;
  }

  totalBeats() {
    const project = this.project;
    const end = project.clips.reduce((max, clip) => Math.max(max, clip.start + clip.length), 0);
    const loopEnd = project.loop?.end || 0;
    return Math.max(32, Math.ceil((Math.max(end, loopEnd) + 8) / 4) * 4);
  }

  render() {
    const project = this.project;
    this.ppb = 30 * clamp(project.settings?.zoom || 1, 0.25, 8);
    const width = Math.max(600, Math.ceil(this.totalBeats() * this.ppb));
    const height = RULER_H + project.tracks.reduce((sum, track) => sum + (track.height || 58), 0);
    this.width = width;
    this.height = height;
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    const dpr = this.dpr;
    this.canvas.width = Math.ceil(width * dpr);
    this.canvas.height = Math.ceil(height * dpr);
    this.cache.width = Math.ceil(width * dpr);
    this.cache.height = Math.ceil(height * dpr);
    this.renderHeads();
    this.drawStatic();
    this.draw();
  }

  renderHeads() {
    const project = this.project;
    const selected = project.settings?.selectedTrackId;
    this.heads.textContent = '';
    const spacer = document.createElement('div');
    spacer.className = 'ms-track-head-spacer';
    this.heads.append(spacer);
    project.tracks.forEach((track, index) => {
      const row = document.createElement('div');
      row.className = `ms-track-head${track.id === selected ? ' is-on' : ''}`;
      row.style.height = `${track.height || 58}px`;
      row.style.setProperty('--track-color', track.color || '#f59e0b');
      const instrument = project.instruments.find((ins) => ins.id === track.instrumentId);
      const channel = project.mixer.channels[track.id] || {};
      row.innerHTML = `
        <span class="ms-track-dot"></span>
        <div class="ms-track-main">
          <div class="ms-track-name">${escape(track.name)}</div>
          <div class="ms-track-sub">${escape(instrument?.name || (track.type === 'audio' ? 'Audio track' : 'Instrument'))}</div>
        </div>
        <div class="ms-track-buttons">
          <button type="button" data-mute class="${channel.mute ? 'is-on' : ''}" title="Mute">M</button>
          <button type="button" data-solo class="${channel.solo ? 'is-solo' : ''}" title="Solo">S</button>
        </div>`;
      row.addEventListener('click', (event) => {
        if (event.target.closest('button')) return;
        this.on.onSelectTrack?.(track.id);
      });
      row.querySelector('[data-mute]').addEventListener('click', () => this.on.onToggleMute?.(track.id));
      row.querySelector('[data-solo]').addEventListener('click', () => this.on.onToggleSolo?.(track.id));
      this.heads.append(row);
      void index;
    });
    const add = document.createElement('div');
    add.className = 'ms-track-head';
    add.style.height = '34px';
    add.innerHTML = '<button class="ms-tinybtn" type="button" data-add-track><span class="lucide">+</span>Add track</button>';
    add.querySelector('[data-add-track]').addEventListener('click', () => this.on.onAddTrack?.());
    this.heads.append(add);
  }

  drawStatic() {
    const ctx = this.cache.getContext('2d');
    const dpr = this.dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    const project = this.project;
    const beats = this.totalBeats();
    const ppb = this.ppb;

    // Lane background
    ctx.fillStyle = '#0a0b0e';
    ctx.fillRect(0, 0, this.width, this.height);
    let y = RULER_H;
    for (const track of project.tracks) {
      const h = track.height || 58;
      ctx.fillStyle = track.id === project.settings?.selectedTrackId ? '#141821' : '#0d0f14';
      ctx.fillRect(0, y, this.width, h);
      ctx.strokeStyle = '#1a1e26';
      ctx.beginPath();
      ctx.moveTo(0, y + h - 0.5);
      ctx.lineTo(this.width, y + h - 0.5);
      ctx.stroke();
      y += h;
    }

    // Loop region
    if (project.loop?.enabled) {
      const x1 = project.loop.start * ppb;
      const x2 = project.loop.end * ppb;
      ctx.fillStyle = 'rgba(245, 158, 11, 0.06)';
      ctx.fillRect(x1, 0, x2 - x1, this.height);
      ctx.fillStyle = 'rgba(245, 158, 11, 0.55)';
      ctx.fillRect(x1, 0, 2, this.height);
      ctx.fillRect(x2 - 2, 0, 2, this.height);
    }

    // Grid
    const beatsPerBar = project.timeSignature[0] || 4;
    for (let beat = 0; beat <= beats; beat += 1) {
      const x = Math.round(beat * ppb) + 0.5;
      const isBar = beat % beatsPerBar === 0;
      ctx.strokeStyle = isBar ? '#2a3040' : '#171b23';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, this.height);
      ctx.stroke();
    }

    // Clips
    for (const clip of project.clips) {
      const track = trackById(project, clip.trackId);
      if (!track) continue;
      const index = project.tracks.indexOf(track);
      const top = this.laneTop(index);
      const height = (track.height || 58) - 4;
      const x = clip.start * ppb + 1;
      const w = Math.max(6, clip.length * ppb - 2);
      const color = track.color || '#f59e0b';
      ctx.save();
      ctx.translate(x, top + 2);
      roundedRect(ctx, 0, 0, w, height, 5);
      ctx.fillStyle = hexAlpha(color, 0.22);
      ctx.fill();
      ctx.strokeStyle = hexAlpha(color, 0.6);
      ctx.stroke();
      const selected = clip.id === project.settings?.selectedClipId;
      if (selected) {
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.5;
        roundedRect(ctx, 0.5, 0.5, w - 1, height - 1, 5);
        ctx.stroke();
      }
      // Clip header + note preview
      ctx.fillStyle = hexAlpha(color, 0.75);
      ctx.fillRect(0, 0, w, Math.min(16, height));
      ctx.fillStyle = '#f8fafc';
      ctx.font = '600 9px Inter, system-ui, sans-serif';
      ctx.textBaseline = 'top';
      const label = clipLabel(project, clip);
      ctx.fillText(ellipsize(ctx, label, w - 8), 5, 3);
      if (clip.patternId && height > 26) {
        const pattern = patternById(project, clip.patternId);
        if (pattern) {
          const notes = pattern.notes.slice(0, 220);
          ctx.fillStyle = hexAlpha(color, 0.75);
          for (const note of notes) {
            const px = ((note.start / Math.max(0.125, pattern.length)) * w);
            const py = 18 + ((108 - note.pitch) / 84) * Math.max(1, height - 22);
            const pw = Math.max(1, (note.duration / pattern.length) * w);
            ctx.fillRect(px, Math.min(height - 4, py), Math.max(1, pw), 1.5);
          }
        }
      } else if (clip.assetId && height > 26) {
        ctx.strokeStyle = hexAlpha(color, 0.45);
        ctx.beginPath();
        for (let i = 0; i < w; i += 3) {
          const amp = 3 + Math.sin(i * 0.7) * 2 + Math.sin(i * 0.19) * 4;
          ctx.moveTo(i, height / 2 + amp);
          ctx.lineTo(i, height / 2 - amp);
        }
        ctx.stroke();
      }
      if (w > 12) {
        ctx.strokeStyle = hexAlpha(color, 0.9);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(w - 1, 0);
        ctx.lineTo(w - 1, height);
        ctx.stroke();
      }
      ctx.restore();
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
    for (let bar = 0; bar * beatsPerBar <= beats; bar += 1) {
      const beat = bar * beatsPerBar;
      const x = beat * ppb;
      ctx.fillStyle = '#6b7383';
      ctx.fillText(String(bar + 1), x + 4, RULER_H / 2);
      if (bar % 4 === 0 || ppb > 30) {
        for (let b = 1; b < beatsPerBar; b += 1) {
          ctx.fillStyle = '#343b4a';
          ctx.fillRect(x + b * ppb, RULER_H - 5, 1, 5);
        }
      }
    }
  }

  draw() {
    const ctx = this.canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.drawImage(this.cache, 0, 0);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const project = this.project;
    const ppb = this.ppb;
    const playhead = this.getPlayhead();

    if (this.drag?.preview) {
      const { trackId, start, length } = this.drag.preview;
      const track = trackById(project, trackId);
      if (track) {
        const index = project.tracks.indexOf(track);
        const top = this.laneTop(index);
        const height = (track.height || 58) - 4;
        ctx.fillStyle = 'rgba(245, 158, 11, 0.25)';
        ctx.fillRect(start * ppb, top + 2, Math.max(4, length * ppb), height);
        ctx.strokeStyle = '#f59e0b';
        ctx.strokeRect(start * ppb + 0.5, top + 2.5, Math.max(4, length * ppb), height);
      }
    }

    ctx.strokeStyle = '#22d3ee';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(playhead * ppb, 0);
    ctx.lineTo(playhead * ppb, this.height);
    ctx.stroke();
    ctx.fillStyle = '#22d3ee';
    ctx.beginPath();
    ctx.moveTo(playhead * ppb - 4, 0);
    ctx.lineTo(playhead * ppb + 4, 0);
    ctx.lineTo(playhead * ppb, 6);
    ctx.closePath();
    ctx.fill();
  }

  pointerDown(event) {
    if (event.button === 2) return;
    const pos = this.point(event);
    if (pos.y < RULER_H) {
      this.on.onSeek?.(Math.max(0, pos.beat));
      return;
    }
    const lane = this.trackAt(pos.y);
    if (!lane) return;
    const hit = this.clipAt(pos.x, lane.track.id);
    if (hit) {
      this.on.onSelectClip?.(hit.clip.id);
      if (!this.canEdit()) return;
      const edge = pos.x > (hit.clip.start + hit.clip.length) * this.ppb - 7;
      this.drag = {
        mode: edge ? 'resize' : 'move',
        clipId: hit.clip.id,
        startX: pos.x,
        original: { start: hit.clip.start, length: hit.clip.length },
        preview: { trackId: hit.clip.trackId, start: hit.clip.start, length: hit.clip.length },
        moved: false,
      };
      this.canvas.setPointerCapture(event.pointerId);
    } else {
      this.on.onSelectTrack?.(lane.track.id);
      this.on.onSeek?.(Math.max(0, pos.beat));
    }
  }

  pointerMove(event) {
    if (!this.drag) {
      const pos = this.point(event);
      const lane = pos.y >= RULER_H ? this.trackAt(pos.y) : null;
      const hit = lane ? this.clipAt(pos.x, lane.track.id) : null;
      if (hit && pos.x > (hit.clip.start + hit.clip.length) * this.ppb - 7) this.canvas.style.cursor = 'ew-resize';
      else if (hit) this.canvas.style.cursor = 'grab';
      else this.canvas.style.cursor = 'default';
      return;
    }
    const pos = this.point(event);
    const delta = (pos.x - this.drag.startX) / this.ppb;
    const snap = this.snapValue();
    if (Math.abs(delta) > 0.01) this.drag.moved = true;
    if (this.drag.mode === 'move') {
      this.drag.preview.start = Math.max(0, Math.round((this.drag.original.start + delta) / snap) * snap);
    } else {
      this.drag.preview.length = Math.max(snap, Math.round((this.drag.original.length + delta) / snap) * snap);
    }
    this.draw();
  }

  pointerUp() {
    if (!this.drag) return;
    const drag = this.drag;
    this.drag = null;
    if (!drag.moved) {
      this.draw();
      return;
    }
    if (drag.mode === 'move') this.on.onMoveClip?.(drag.clipId, drag.preview.start);
    else this.on.onResizeClip?.(drag.clipId, drag.preview.length);
    this.render();
  }

  doubleClick(event) {
    if (!this.canEdit()) return;
    const pos = this.point(event);
    if (pos.y < RULER_H) return;
    const lane = this.trackAt(pos.y);
    if (!lane) return;
    const hit = this.clipAt(pos.x, lane.track.id);
    if (hit) {
      this.on.onOpenClip?.(hit.clip.id);
      return;
    }
    const snap = this.snapValue();
    this.on.onCreateClip?.(lane.track.id, Math.floor(pos.beat / snap) * snap);
  }

  contextMenu(event) {
    if (!this.canEdit()) return;
    const pos = this.point(event);
    const lane = pos.y >= RULER_H ? this.trackAt(pos.y) : null;
    const hit = lane ? this.clipAt(pos.x, lane.track.id) : null;
    if (!hit) return;
    event.preventDefault();
    this.on.onSelectClip?.(hit.clip.id);
    this.on.onContextMenu?.(event, { type: 'clip', id: hit.clip.id });
  }

  point(event) {
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    return { x, y, beat: this.beatAt(x) };
  }

  clipAt(x, trackId) {
    const beat = this.beatAt(x);
    const clips = this.project.clips.filter((clip) => clip.trackId === trackId);
    for (let i = clips.length - 1; i >= 0; i -= 1) {
      const clip = clips[i];
      if (beat >= clip.start && beat <= clip.start + clip.length) return { clip };
    }
    return null;
  }

  snapValue() {
    const project = this.project;
    return project.settings?.snap === false ? 0.125 : Math.max(0.0625, Number(project.settings?.grid) || 0.25);
  }

  frame() {
    if (!this.cache.width) return;
    this.draw();
  }
}

function clipLabel(project, clip) {
  if (clip.name) return clip.name;
  if (clip.patternId) return patternById(project, clip.patternId)?.name || 'Pattern';
  if (clip.assetId) return project.assets.find((asset) => asset.id === clip.assetId)?.name || 'Audio';
  return 'Clip';
}

function roundedRect(ctx, x, y, width, height, radius) {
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

function hexAlpha(hex, alpha) {
  const value = /^#([0-9a-f]{6})$/i.exec(hex || '');
  if (!value) return `rgba(245, 158, 11, ${alpha})`;
  const int = parseInt(value[1], 16);
  return `rgba(${(int >> 16) & 255}, ${(int >> 8) & 255}, ${int & 255}, ${alpha})`;
}

function ellipsize(ctx, text, width) {
  let value = String(text);
  if (ctx.measureText(value).width <= width) return value;
  while (value.length > 1 && ctx.measureText(`${value}…`).width > width) value = value.slice(0, -1);
  return `${value}…`;
}

function escape(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}
