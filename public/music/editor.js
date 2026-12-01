/* Cascade Music Studio — editor shell.
 *
 * Wires the shared project model, live player, arrangement, piano roll, mixer,
 * sample browser, collaboration and export UI together. All mutations live in
 * actions.js; this file owns state, DOM and the transport. */

import { normalizeProject, uid, defaultInstrument, projectEndBeat, secondsPerBeat, automationFor } from './schema.mjs';
import { PRESET_BY_ID, presetsFor } from './presets.mjs';
import { createActions } from './actions.js';
import { PlaylistView } from './playlist.js';
import { PianoRollView } from './pianoroll.js';
import { MusicPlayer } from './player.js';
import { renderProject, renderStems, uploadRender, wavBytes, downloadBlob } from './export.js';
import { renderBrowser, renderMixer, renderChannels, renderSteps, renderEffects, renderInspector, escape } from './views.js';
import { exportMidi } from './midi.mjs';

const doc = window.__DOC__ || { id: '', filename: 'Song', content: {}, version: 1 };
const meta = window.__MUSIC_META__ || {};
const $ = (selector) => document.querySelector(selector);
const byId = (id) => document.getElementById(id);

let project = normalizeProject(doc.content || {});
let workspace = null;
let player = null;
let playlist = null;
let piano = null;
let frameHandle = 0;
let restartTimer = null;
let remoteTimer = null;
let midiAccess = null;
let previewAudio = null;
let lastPositionLabel = '';

const state = {
  tab: 'piano',
  browserTab: 'instruments',
  search: '',
  tool: 'draw',
  selectedTrackId: project.settings.selectedTrackId,
  selectedPatternId: project.settings.selectedPatternId,
  selectedClipId: project.settings.selectedClipId,
  selectionNotes: [],
  effectsTarget: null,
  library: { items: [] },
  history: [],
  future: [],
  playing: false,
  recording: false,
  syncPlayback: false,
  exportBusy: false,
  status: 'Ready',
  lastRemote: 0,
  lastTransportAt: 0,
};

function canEdit() {
  return window.__ACCESS__?.canEdit !== false && meta.canEdit !== false;
}

function toast(message, bad = false) {
  state.status = message;
  renderStatus();
  if (window.cascadeToast) window.cascadeToast(message, bad);
}

function beatsPerBar() {
  return project.timeSignature[0] || 4;
}

function positionLabel(beat) {
  const beatValue = Math.max(0, Number(beat) || 0);
  const bar = Math.floor(beatValue / beatsPerBar()) + 1;
  const withinBar = beatValue % beatsPerBar();
  const beatInBar = Math.floor(withinBar) + 1;
  const sixteenth = Math.floor((withinBar % 1) * 4) + 1;
  return `${bar}.${beatInBar}.${sixteenth}`;
}

function syncProjectSettings() {
  project.settings.selectedTrackId = state.selectedTrackId;
  project.settings.selectedPatternId = state.selectedPatternId;
  project.settings.selectedClipId = state.selectedClipId;
  const track = project.tracks.find((item) => item.id === state.selectedTrackId);
  project.settings.selectedInstrumentId = track?.instrumentId || project.settings.selectedInstrumentId;
}

function currentPattern() {
  return project.patterns.find((pattern) => pattern.id === state.selectedPatternId) || null;
}

function currentTrack() {
  return project.tracks.find((track) => track.id === state.selectedTrackId) || null;
}

function selectionNotes() {
  const pattern = currentPattern();
  if (!pattern) return [];
  const ids = new Set(state.selectionNotes);
  return pattern.notes.filter((note) => ids.has(note.id));
}

function assetUrl(asset) {
  if (!asset) return '';
  if (asset.libraryId) return `/api/music/library/${encodeURIComponent(asset.libraryId)}`;
  if (meta.shareToken) return `/s/${encodeURIComponent(meta.shareToken)}/audio/${encodeURIComponent(asset.id)}`;
  return `/api/music/projects/${encodeURIComponent(doc.id)}/audio/${encodeURIComponent(asset.id)}`;
}

/* ------------------------------------------------------------------------- */
/* Mutation plumbing                                                         */
/* ------------------------------------------------------------------------- */

function pushHistory(label) {
  try {
    state.history.push(JSON.stringify(project));
    if (state.history.length > 60) state.history.shift();
    state.future = [];
  } catch { /* history is best effort */ }
  void label;
}

function mutate(label, fn, options = {}) {
  if (!canEdit()) {
    toast('Read-only access — changes are disabled', true);
    return false;
  }
  pushHistory(label);
  fn(project);
  project.updatedAt = new Date().toISOString();
  syncProjectSettings();
  player.setProject(project, { force: !!options.structural });
  player.metronome = !!project.settings.metronome;
  if (options.mixer) player.syncMixer();
  if (options.structural && state.playing) {
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      player.restartAtCurrent().catch(() => {});
    }, options.restartDelay ?? 140);
  }
  workspace?.schedule();
  refresh(options.render || 'all');
  renderTransport();
  return true;
}

function applyContent(content, { remote = false, resetHistory = true } = {}) {
  project = normalizeProject(content || {});
  state.selectedTrackId = project.settings.selectedTrackId || project.tracks[0]?.id || null;
  state.selectedPatternId = project.settings.selectedPatternId || project.patterns.find((pattern) => pattern.trackId === state.selectedTrackId)?.id || project.patterns[0]?.id || null;
  state.selectedClipId = project.settings.selectedClipId || null;
  state.selectionNotes = state.selectionNotes.filter((id) => currentPattern()?.notes.some((note) => note.id === id));
  player.setProject(project);
  player.metronome = !!project.settings.metronome;
  player.syncMixer();
  if (state.playing && player.needsRebuild) {
    player.restartAtCurrent().catch(() => {});
  }
  refresh('all');
  renderTransport();
  if (!remote && resetHistory) {
    state.history = [];
    state.future = [];
    workspace?.status?.('Reloaded', 'badge-ok');
  }
}

function undo() {
  if (!state.history.length) {
    toast('Nothing to undo');
    return;
  }
  state.future.push(JSON.stringify(project));
  const previous = state.history.pop();
  applyContent(JSON.parse(previous), { resetHistory: false });
  workspace?.schedule();
  toast('Undo');
}

function redo() {
  if (!state.future.length) {
    toast('Nothing to redo');
    return;
  }
  state.history.push(JSON.stringify(project));
  const next = state.future.pop();
  applyContent(JSON.parse(next), { resetHistory: false });
  workspace?.schedule();
  toast('Redo');
}

/* ------------------------------------------------------------------------- */
/* Rendering                                                                 */
/* ------------------------------------------------------------------------- */

function refresh(mode = 'all') {
  if (mode === 'all' || mode === 'transport') renderTransport();
  if (mode === 'all' || mode === 'browser') renderBrowserPanel();
  if (mode === 'all' || mode === 'playlist') playlist?.render();
  if (mode === 'all' || mode === 'tab') renderLower();
  if (mode === 'all' || mode === 'inspector') renderInspectorPanel();
  if (mode === 'all' || mode === 'status') renderStatus();
}

function renderTransport() {
  const playButton = byId('ms-play');
  if (playButton) {
    playButton.innerHTML = state.playing
      ? '<svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>'
      : '<svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor" aria-hidden="true"><path d="M7 4l13 8-13 8z"/></svg>';
  }
  const record = $('[data-t="record"]');
  if (record) record.classList.toggle('is-on', state.recording);
  const loop = $('[data-t="loop"]');
  if (loop) loop.classList.toggle('is-on', !!project.loop.enabled);
  const metro = $('[data-t="metro"]');
  if (metro) metro.classList.toggle('is-on', !!project.settings.metronome);
  const sync = byId('ms-sync');
  if (sync) sync.classList.toggle('is-on', state.syncPlayback);
  const bpm = byId('ms-bpm');
  if (bpm && document.activeElement !== bpm) bpm.value = project.bpm;
  const timesig = byId('ms-timesig');
  if (timesig && document.activeElement !== timesig) {
    const value = `${project.timeSignature[0]}/${project.timeSignature[1]}`;
    if (!timesig.querySelector(`option[value="${value}"]`)) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = `${project.timeSignature[0]}/${project.timeSignature[1]}`;
      timesig.append(option);
    }
    timesig.value = value;
  }
  byId('ms-status-tempo').textContent = project.bpm;
  byId('ms-status-sig').textContent = `${project.timeSignature[0]}/${project.timeSignature[1]}`;
}

function renderLower() {
  const tabs = byId('ms-tabs');
  const body = byId('ms-tabbody');
  if (!tabs || !body) return;
  const tabsDef = [
    ['piano', 'Piano roll'],
    ['channels', 'Channels'],
    ['steps', 'Step sequencer'],
    ['mixer', 'Mixer'],
    ['effects', 'Effects'],
  ];
  tabs.innerHTML = `${tabsDef.map(([id, label]) => `<button type="button" data-tab="${id}" class="${state.tab === id ? 'is-on' : ''}">${label}</button>`).join('')}<span class="tabs-spacer"></span><span class="ms-pr-hint" id="ms-tab-hint"></span>`;
  tabs.querySelectorAll('[data-tab]').forEach((button) => button.addEventListener('click', () => actions.setTab(button.dataset.tab)));
  const scrollLeft = body.querySelector('.ms-pr-scroll')?.scrollLeft || 0;
  const scrollTop = body.querySelector('.ms-pr-scroll')?.scrollTop || 0;
  piano = null;
  body.textContent = '';
  const hint = byId('ms-tab-hint');
  if (hint) hint.textContent = `${project.tracks.length} tracks · ${project.patterns.length} patterns`;

  if (state.tab === 'mixer') {
    renderMixer(ctx(), body);
    return;
  }
  if (state.tab === 'channels') {
    renderChannels(ctx(), body);
    return;
  }
  if (state.tab === 'steps') {
    renderSteps(ctx(), body);
    return;
  }
  if (state.tab === 'effects') {
    renderEffects(ctx(), body);
    return;
  }

  const pattern = currentPattern();
  if (!pattern) {
    body.innerHTML = '<div class="ms-steps-empty">Select a track and add a pattern to open the piano roll.<div style="margin-top:10px"><button class="ms-tinybtn is-on" type="button" data-empty-add>Add pattern</button></div></div>';
    body.querySelector('[data-empty-add]')?.addEventListener('click', () => actions.addPattern(state.selectedTrackId));
    return;
  }
  const wrap = document.createElement('div');
  wrap.className = 'ms-pianoroll';
  const patterns = project.patterns.filter((item) => item.trackId === pattern.trackId);
  const toolbar = document.createElement('div');
  toolbar.className = 'ms-pr-toolbar';
  const grid = project.settings.grid;
  const snapOptions = [0.0625, 0.125, 0.25, 0.5, 1];
  toolbar.innerHTML = `
    <select class="ms-select" data-pr-pattern>${patterns.map((item) => `<option value="${item.id}"${item.id === pattern.id ? ' selected' : ''}>${escape(item.name)}</option>`).join('')}</select>
    <button class="ms-tinybtn" type="button" data-pr-add-pattern>+ Pattern</button>
    <span class="ms-tsep"></span>
    <button class="ms-tinybtn ${state.tool === 'draw' ? 'is-on' : ''}" type="button" data-tool="draw">Draw <kbd>D</kbd></button>
    <button class="ms-tinybtn ${state.tool === 'select' ? 'is-on' : ''}" type="button" data-tool="select">Select <kbd>S</kbd></button>
    <button class="ms-tinybtn ${state.tool === 'erase' ? 'is-on' : ''}" type="button" data-tool="erase">Erase <kbd>E</kbd></button>
    <span class="ms-tsep"></span>
    <select class="ms-select" data-pr-grid>${snapOptions.map((value) => `<option value="${value}"${Math.abs(grid - value) < 0.001 ? ' selected' : ''}>1/${Math.round(1 / value)}</option>`).join('')}</select>
    <button class="ms-tinybtn" type="button" data-pr-quantize title="Quantize selection (Q)">Quantize</button>
    <select class="ms-select" data-pr-chord aria-label="Insert chord">
      <option value="">Chord…</option>
      <option value="maj">Major</option><option value="min">Minor</option><option value="maj7">Maj7</option><option value="min7">Min7</option><option value="dom7">7</option><option value="sus4">Sus4</option><option value="dim">Dim</option>
    </select>
    <button class="ms-tinybtn" type="button" data-pr-gen>Generate melody</button>
    <span class="ms-pr-len">${pattern.length} beats</span>`;
  wrap.append(toolbar);
  const scroll = document.createElement('div');
  scroll.className = 'ms-pr-scroll';
  const canvas = document.createElement('canvas');
  canvas.id = 'ms-pr-canvas';
  scroll.append(canvas);
  wrap.append(scroll);
  body.append(wrap);
  toolbar.querySelector('[data-pr-pattern]').addEventListener('change', (event) => actions.selectPattern(event.target.value));
  toolbar.querySelector('[data-pr-add-pattern]').addEventListener('click', () => actions.addPattern(pattern.trackId));
  toolbar.querySelectorAll('[data-tool]').forEach((button) => button.addEventListener('click', () => actions.setTool(button.dataset.tool)));
  toolbar.querySelector('[data-pr-grid]').addEventListener('change', (event) => actions.setGrid(Number(event.target.value)));
  toolbar.querySelector('[data-pr-quantize]').addEventListener('click', () => actions.quantizeSelected());
  toolbar.querySelector('[data-pr-chord]').addEventListener('change', (event) => {
    if (!event.target.value) return;
    insertChord(event.target.value);
    event.target.value = '';
  });
  toolbar.querySelector('[data-pr-gen]').addEventListener('click', () => actions.generateMelody());

  piano = new PianoRollView({
    canvas,
    scroll,
    getPattern: currentPattern,
    getProject: () => project,
    getSelection: () => new Set(state.selectionNotes),
    getTool: () => state.tool,
    getPlayhead: localPlayhead,
    canEdit,
    onSeekLocal(beat) {
      const clip = project.clips.find((item) => item.patternId === pattern.id);
      player.seek((clip?.start || 0) + beat);
    },
    onSelect(ids) {
      state.selectionNotes = ids;
      renderInspectorPanel();
    },
    onAddNote: (note) => actions.addNote(note),
    onMoveNotes: (ids, deltaBeat, deltaPitch) => actions.moveNotes(ids, deltaBeat, deltaPitch),
    onResizeNotes: (ids, deltaBeat) => actions.resizeNotes(ids, deltaBeat),
    onSetVelocity: (ids, value) => actions.setVelocity(ids, value),
    onDelete: (id) => actions.deleteNote(id),
    onContextMenu: (event, target) => showContextMenu(event, target),
  });
  piano.setZoom(project.settings.zoom || 1);
  piano.render();
  scroll.scrollLeft = scrollLeft;
  scroll.scrollTop = scrollTop || 0;
  if (!scrollTop) piano.scrollToContent();
}

function localPlayhead() {
  const beat = player ? player.currentBeat() : 0;
  const pattern = currentPattern();
  if (!pattern) return -1;
  const clips = project.clips.filter((clip) => clip.patternId === pattern.id);
  const active = clips.find((clip) => beat >= clip.start && beat < clip.start + clip.length);
  if (active) return (beat - active.start) % pattern.length;
  const first = clips[0];
  if (first) return ((beat - first.start) % pattern.length + pattern.length) % pattern.length;
  return beat % pattern.length;
}

function insertChord(type) {
  if (!canEdit()) return;
  const pattern = currentPattern();
  if (!pattern) return;
  const intervals = { maj: [0, 4, 7], min: [0, 3, 7], maj7: [0, 4, 7, 11], min7: [0, 3, 7, 10], dom7: [0, 4, 7, 10], sus4: [0, 5, 7], dim: [0, 3, 6] }[type] || [0, 4, 7];
  const start = Math.min(pattern.length - 1, Math.max(0, Math.round(localPlayhead() / 0.25) * 0.25));
  const root = 60;
  const notes = intervals.map((interval, index) => ({
    id: uid('n'),
    pitch: root + interval,
    start: start + index * 0.001,
    duration: 1,
    velocity: 0.75,
  }));
  mutate('Insert chord', () => {
    pattern.notes.push(...notes);
    pattern.notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
    state.selectionNotes = notes.map((note) => note.id);
  }, { render: 'all' });
}

function renderBrowserPanel() {
  renderBrowser(byId('ms-app'), ctx());
  window.cascadePaintIcons?.(byId('ms-browser'));
}

function renderInspectorPanel() {
  state.selectionNotes = state.selectionNotes.filter((id) => currentPattern()?.notes.some((note) => note.id === id));
  renderInspector(byId('ms-app'), ctx());
  window.cascadePaintIcons?.(byId('ms-inspector'));
}

function renderStatus() {
  const pos = player ? positionLabel(player.currentBeat()) : '1.1.1';
  byId('ms-status-pos').textContent = pos;
  byId('ms-status-tracks').textContent = `${project.tracks.length} tracks`;
  byId('ms-status-voices').textContent = player?.graph ? 'live engine' : 'engine idle';
  byId('ms-status-hint').textContent = state.status;
}

function ctx() {
  return {
    project,
    state,
    actions,
    library: state.library,
    canEdit: canEdit(),
    player,
    getPlayhead: () => (player ? player.currentBeat() : 0),
  };
}

/* ------------------------------------------------------------------------- */
/* Playback and transport                                                    */
/* ------------------------------------------------------------------------- */

async function togglePlay() {
  if (!player) return;
  if (state.playing) {
    player.pause();
    broadcastTransport('pause');
  } else {
    await player.play(player.position);
    broadcastTransport('play', player.position);
  }
}

function broadcastTransport(action, beat = null) {
  if (!state.syncPlayback) return;
  state.lastTransportAt = Date.now();
  const collab = workspace?.collab;
  collab?.sendCustom?.({ transport: action, beat, at: Date.now(), bpm: project.bpm });
}

function onCustomMessage(payload, from) {
  if (!payload || typeof payload !== 'object') return;
  if (!state.syncPlayback || payload.transport === undefined) return;
  // Do not react to our own relayed message.
  if (Date.now() - (state.lastTransportAt || 0) < 700) return;
  if (payload.transport === 'play') {
    player.seek(Number(payload.beat) || 0);
    if (!state.playing) player.play(player.position);
  } else if (payload.transport === 'pause') {
    if (state.playing) player.pause();
  } else if (payload.transport === 'seek') {
    player.seek(Number(payload.beat) || 0);
  }
  void from;
}

window.__cascadeCustomMessage = onCustomMessage;

async function toggleRecord() {
  if (!canEdit()) {
    toast('Read-only access', true);
    return;
  }
  if (!state.recording) {
    try {
      const audioTrack = project.tracks.find((track) => track.id === state.selectedTrackId && track.type === 'audio') || null;
      await player.startRecording(audioTrack?.id || null);
      state.recording = true;
      if (!state.playing) await player.play(player.position);
      renderTransport();
      toast('Recording from microphone — press record again to stop');
    } catch (err) {
      toast(`Microphone unavailable: ${err.message}`, true);
    }
    return;
  }
  const result = await player.stopRecording();
  state.recording = false;
  renderTransport();
  if (!result?.blob) {
    toast('No audio was captured', true);
    return;
  }
  try {
    const stamp = new Date().toISOString().slice(11, 19);
    const form = new FormData();
    form.append('file', result.blob, `Recording ${stamp}.webm`);
    const response = await fetch('/api/music/upload', { method: 'POST', body: form, credentials: 'same-origin' });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || 'Upload failed');
    actions.addRecordedAudio({
      fileId: body.file.id,
      duration: body.file.duration || 4,
      name: body.file.filename,
      startBeat: result.startBeat,
    });
    toast('Recording added to the arrangement');
  } catch (err) {
    toast(err.message || 'Could not save the recording', true);
  }
}

/* ------------------------------------------------------------------------- */
/* Export                                                                    */
/* ------------------------------------------------------------------------- */

function openExportDialog() {
  const dialog = byId('ms-export-dialog');
  if (!dialog) return;
  byId('ms-export-result').classList.remove('is-on');
  byId('ms-export-progress').style.width = '0%';
  byId('ms-export-name').value = project.name || doc.filename.replace(/\.[^.]+$/, '');
  byId('ms-export-loop').checked = !!project.loop.enabled;
  dialog.showModal();
}

async function startExport() {
  if (state.exportBusy) return;
  if (!doc.id) return;
  if (!canEdit() && !meta.shareToken) {
    toast('Sign in with edit access to save exports to Cascade Files', true);
    return;
  }
  state.exportBusy = true;
  const button = byId('ms-export-start');
  button.disabled = true;
  button.innerHTML = '<span class="lucide">…</span>Rendering';
  const resultBox = byId('ms-export-result');
  const progress = byId('ms-export-progress');
  const format = byId('ms-export-format').value;
  const sampleRate = Number(byId('ms-export-rate').value);
  const bitDepth = Number(byId('ms-export-depth').value);
  const bitrate = Number(byId('ms-export-bitrate').value);
  const filename = byId('ms-export-name').value.trim() || project.name;
  const stems = byId('ms-export-stems').checked;
  const loopOnly = byId('ms-export-loop').checked;
  resultBox.classList.remove('is-on');
  resultBox.textContent = '';
  progress.style.width = '4%';
  try {
    if (meta.shareToken) {
      if (stems) throw new Error('Sign in to save individual stems; share links can download the mix.');
      const rendered = await renderProject(project, {
        projectId: doc.id,
        shareToken: meta.shareToken,
        sampleRate,
        loopOnly,
        onStage: ({ stage }) => { resultBox.textContent = stage || 'Rendering'; },
      });
      progress.style.width = '100%';
      const wav = wavBytes(rendered.channels, sampleRate, bitDepth);
      downloadBlob(`${filename}.wav`, new Blob([wav], { type: 'audio/wav' }));
      resultBox.classList.add('is-on');
      resultBox.innerHTML = `<strong>${escape(filename)}.wav</strong> · ${Math.round(rendered.seconds)}s · downloaded to this device.`;
      return;
    }
    if (stems) {
      const rendered = await renderStems(project, {
        projectId: doc.id,
        shareToken: meta.shareToken,
        sampleRate,
        loopOnly,
        onStage: ({ track, stage }) => {
          resultBox.textContent = `${stage || 'Rendering'}${track ? ` · ${track}` : ''}`;
        },
      });
      progress.style.width = '65%';
      const wavs = rendered.map((stem) => wavBytes(stem.channels, sampleRate, bitDepth));
      const labels = rendered.map((stem) => stem.label);
      const body = await uploadRender(doc.id, { wavs, format: 'wav', sampleRate, bitDepth, bitrate, stems: true, filename, labels });
      progress.style.width = '100%';
      showExportResult(body.export, `${rendered.length} stems`);
    } else {
      const rendered = await renderProject(project, {
        projectId: doc.id,
        shareToken: meta.shareToken,
        sampleRate,
        loopOnly,
        onStage: ({ stage }) => { resultBox.textContent = stage || 'Rendering'; },
      });
      progress.style.width = '65%';
      const wav = wavBytes(rendered.channels, sampleRate, bitDepth);
      const body = await uploadRender(doc.id, { wavs: [wav], format, sampleRate, bitDepth, bitrate, stems: false, filename, labels: [filename] });
      progress.style.width = '100%';
      showExportResult(body.export, `${Math.round(rendered.seconds)}s`);
    }
  } catch (err) {
    resultBox.classList.add('is-on');
    resultBox.textContent = `Export failed: ${err.message}`;
    progress.style.width = '0%';
  } finally {
    state.exportBusy = false;
    button.disabled = false;
    button.innerHTML = '<span class="lucide">↓</span>Render & save';
  }
}

function showExportResult(exported, detail) {
  const box = byId('ms-export-result');
  box.classList.add('is-on');
  box.innerHTML = `<strong>${escape(exported.filename)}</strong> · ${detail} · ${(exported.size / 1024 / 1024).toFixed(1)} MB<br/>
    <a href="${exported.downloadUrl}" target="_blank" rel="noopener">Download</a> ·
    <a href="${exported.fileUrl}" target="_blank" rel="noopener">Open in Cascade Files</a>`;
}

function downloadMidi() {
  try {
    const bytes = exportMidi(project);
    downloadBlob(`${(project.name || 'song').replace(/[^\w.-]+/g, '-')}.mid`, new Blob([bytes], { type: 'audio/midi' }));
    toast('MIDI exported');
  } catch (err) {
    toast(err.message || 'Could not export MIDI', true);
  }
}

async function sendTo(app) {
  if (!canEdit()) return;
  try {
    toast(`Preparing ${app === 'motion' ? 'Motion' : 'Game Studio'} project…`);
    await workspace?.saveNow?.(true);
    if (workspace?.collab?.connected) await new Promise((resolve) => setTimeout(resolve, 900));
    const response = await fetch(`/api/music/projects/${encodeURIComponent(doc.id)}/to-${app}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      credentials: 'same-origin',
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || 'Export failed');
    toast(`Created a ${app === 'motion' ? 'Motion' : 'Game Studio'} project`);
    window.open(body.url, '_blank', 'noopener');
  } catch (err) {
    toast(err.message, true);
  }
}

/* ------------------------------------------------------------------------- */
/* Context menu and samples                                                  */
/* ------------------------------------------------------------------------- */

function showContextMenu(event, target) {
  closeContextMenu();
  const menu = document.createElement('div');
  menu.className = 'ms-context';
  menu.id = 'ms-context-menu';
  const actionsList = [];
  if (target.type === 'clip') {
    actionsList.push(['Duplicate clip', () => actions.duplicateClip(target.id)]);
    actionsList.push(['Split at playhead', () => actions.splitClip(target.id)]);
    actionsList.push(['sep']);
    actionsList.push(['Delete clip', () => actions.deleteClip(target.id)]);
  } else if (target.type === 'notes') {
    actionsList.push(['Duplicate', () => actions.duplicateSelection()]);
    actionsList.push(['Quantize', () => actions.quantizeSelected()]);
    actionsList.push(['Transpose +12', () => actions.transposeSelected(12)]);
    actionsList.push(['Transpose −12', () => actions.transposeSelected(-12)]);
    actionsList.push(['sep']);
    actionsList.push(['Delete', () => actions.deleteSelectedNotes()]);
  }
  actionsList.forEach(([label, fn]) => {
    if (label === 'sep') {
      const sep = document.createElement('div');
      sep.className = 'sep';
      menu.append(sep);
      return;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', () => {
      closeContextMenu();
      fn();
    });
    menu.append(button);
  });
  menu.style.left = `${Math.min(window.innerWidth - 190, event.clientX)}px`;
  menu.style.top = `${Math.min(window.innerHeight - 190, event.clientY)}px`;
  byId('ms-context').append(menu);
  setTimeout(() => {
    document.addEventListener('pointerdown', closeContextMenu, { once: true });
  }, 0);
}

function closeContextMenu() {
  byId('ms-context').textContent = '';
}

function previewUrl(url) {
  try {
    if (previewAudio) previewAudio.pause();
    previewAudio = new Audio(url);
    previewAudio.play().catch(() => toast('Preview unavailable', true));
  } catch {
    toast('Preview unavailable', true);
  }
}

function previewAsset(assetId) {
  const asset = project.assets.find((item) => item.id === assetId);
  if (asset) previewUrl(assetUrl(asset));
}

async function uploadSample(file) {
  if (!file || !canEdit()) return;
  try {
    const form = new FormData();
    form.append('file', file, file.name);
    const response = await fetch('/api/music/upload', { method: 'POST', body: form, credentials: 'same-origin' });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || 'Upload failed');
    actions.addSampleAsset({
      fileId: body.file.id,
      name: body.file.filename,
      duration: body.file.duration,
      sampleRate: body.file.sampleRate,
      channels: body.file.channels,
    });
  } catch (err) {
    toast(err.message || 'Could not upload that sample', true);
  }
}

/* ------------------------------------------------------------------------- */
/* Layout splitters                                                          */
/* ------------------------------------------------------------------------- */

function bindSplitters() {
  document.querySelectorAll('[data-split]').forEach((splitter) => {
    splitter.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      const kind = splitter.dataset.split;
      const startX = event.clientX;
      const startY = event.clientY;
      const browser = byId('ms-browser');
      const inspector = byId('ms-inspector');
      const playlistEl = byId('ms-playlist');
      const startBrowser = browser.offsetWidth;
      const startInspector = inspector.offsetWidth;
      const startPlaylist = playlistEl.offsetHeight;
      splitter.setPointerCapture(event.pointerId);
      const move = (moveEvent) => {
        if (kind === 'left') {
          browser.style.width = `${Math.max(180, Math.min(440, startBrowser + moveEvent.clientX - startX))}px`;
        } else if (kind === 'right') {
          inspector.style.width = `${Math.max(210, Math.min(460, startInspector - moveEvent.clientX + startX))}px`;
        } else {
          playlistEl.style.height = `${Math.max(120, Math.min(window.innerHeight * 0.7, startPlaylist + moveEvent.clientY - startY))}px`;
        }
      };
      const up = () => {
        splitter.removeEventListener('pointermove', move);
        splitter.removeEventListener('pointerup', up);
        try {
          localStorage.setItem('cascade:music:panels', JSON.stringify({
            browser: browser.offsetWidth,
            inspector: inspector.offsetWidth,
            playlist: playlistEl.offsetHeight,
          }));
        } catch { /* ignore */ }
      };
      splitter.addEventListener('pointermove', move);
      splitter.addEventListener('pointerup', up);
    });
  });
}

function restoreLayout() {
  try {
    const saved = JSON.parse(localStorage.getItem('cascade:music:panels') || 'null');
    if (!saved) return;
    if (saved.browser) byId('ms-browser').style.width = `${saved.browser}px`;
    if (saved.inspector) byId('ms-inspector').style.width = `${saved.inspector}px`;
    if (saved.playlist) byId('ms-playlist').style.height = `${saved.playlist}px`;
  } catch { /* ignore */ }
}

/* ------------------------------------------------------------------------- */
/* Commands and keyboard                                                     */
/* ------------------------------------------------------------------------- */

const commands = {
  save: () => workspace?.saveNow(true),
  settings: () => {
    const input = byId('ms-inspector-body')?.querySelector('[data-project-name]');
    input?.focus();
    input?.select();
  },
  export: openExportDialog,
  'import-midi': () => byId('ms-midi-input').click(),
  'export-midi': downloadMidi,
  'to-motion': () => sendTo('motion'),
  'to-game': () => sendTo('game'),
  undo,
  redo,
  duplicate: () => actions.duplicateSelection(),
  delete: () => actions.deleteSelection(),
  quantize: () => actions.quantizeSelected(),
  'select-all': () => actions.selectAllNotes(),
  'add-track': () => actions.addInstrumentTrack('synth-fat-saw'),
  'add-audio-track': () => actions.addAudioTrack(),
  'add-pattern': () => actions.addPattern(state.selectedTrackId),
  'duplicate-pattern': () => actions.duplicatePattern(state.selectedPatternId),
  'add-drum-pattern': () => {
    actions.addInstrumentTrack('drums-909');
    setTimeout(() => actions.generateDrums('house', 2), 50);
  },
  'add-chords': () => actions.generateChords(),
  'add-melody': () => actions.generateMelody(),
  'zoom-in': () => actions.zoom(1),
  'zoom-out': () => actions.zoom(-1),
  'tab-piano': () => actions.setTab('piano'),
  'tab-channels': () => actions.setTab('channels'),
  'tab-steps': () => actions.setTab('steps'),
  'tab-mixer': () => actions.setTab('mixer'),
  'tab-effects': () => actions.setTab('effects'),
  shortcuts: () => byId('ms-shortcuts-dialog').showModal(),
  'split-clip': () => {
    if (state.selectedClipId) actions.splitClip(state.selectedClipId);
    else toast('Select a clip first');
  },
};

function closeMenus() {
  document.querySelectorAll('details.ms-menu[open]').forEach((details) => details.removeAttribute('open'));
}

function bindMenus() {
  document.querySelectorAll('[data-cmd]').forEach((button) => {
    button.addEventListener('click', () => {
      closeMenus();
      const run = commands[button.dataset.cmd];
      if (run) run();
    });
  });
  document.querySelectorAll('details.ms-menu > summary').forEach((summary) => {
    summary.addEventListener('click', () => {
      const parent = summary.parentElement;
      setTimeout(() => {
        document.querySelectorAll('details.ms-menu[open]').forEach((details) => {
          if (details !== parent) details.removeAttribute('open');
        });
      }, 0);
    });
  });
  document.addEventListener('pointerdown', (event) => {
    if (!event.target.closest('details.ms-menu')) closeMenus();
  });
}

function isTyping(event) {
  const target = event.target;
  return target instanceof HTMLElement && (target.matches('input, textarea, select, [contenteditable="true"]') || target.closest('[contenteditable="true"]'));
}

function bindKeyboard() {
  document.addEventListener('keydown', (event) => {
    if (isTyping(event)) return;
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key;
    if (mod && key.toLowerCase() === 'z') {
      event.preventDefault();
      if (event.shiftKey) redo();
      else undo();
      return;
    }
    if (mod && key.toLowerCase() === 'y') {
      event.preventDefault();
      redo();
      return;
    }
    if (mod && key.toLowerCase() === 'd') {
      event.preventDefault();
      actions.duplicateSelection();
      return;
    }
    if (mod && key.toLowerCase() === 'e') {
      event.preventDefault();
      openExportDialog();
      return;
    }
    if (mod && key.toLowerCase() === 'a') {
      event.preventDefault();
      actions.selectAllNotes();
      return;
    }
    if (key === ' ') {
      event.preventDefault();
      togglePlay();
      return;
    }
    if (key === 'Delete' || key === 'Backspace') {
      event.preventDefault();
      actions.deleteSelection();
      return;
    }
    if (key === 'Escape') {
      closeContextMenu();
      closeMenus();
      return;
    }
    if (mod) return;
    if (key.toLowerCase() === 'r') { event.preventDefault(); toggleRecord(); return; }
    if (key.toLowerCase() === 'l') {
      event.preventDefault();
      actions.setLoop({ enabled: !project.loop.enabled });
      return;
    }
    if (key.toLowerCase() === 'k') {
      event.preventDefault();
      mutate('Metronome', () => { project.settings.metronome = !project.settings.metronome; }, { render: 'transport' });
      return;
    }
    if (key.toLowerCase() === 'q') {
      event.preventDefault();
      actions.quantizeSelected();
      return;
    }
    if (key === '+' || key === '=') { actions.zoom(1); return; }
    if (key === '-' || key === '_') { actions.zoom(-1); return; }
    if (key === 'Home') { player.seek(0); return; }
    if (['1', '2', '3', '4', '5'].includes(key)) {
      actions.setTab(['piano', 'channels', 'steps', 'mixer', 'effects'][Number(key) - 1]);
      return;
    }
    if (state.tab === 'piano') {
      if (key.toLowerCase() === 'd') { actions.setTool('draw'); return; }
      if (key.toLowerCase() === 's') { actions.setTool('select'); return; }
      if (key.toLowerCase() === 'e') { actions.setTool('erase'); return; }
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(key) && state.selectionNotes.length) {
        event.preventDefault();
        const step = event.shiftKey ? 12 : 1;
        const grid = project.settings.grid;
        if (key === 'ArrowUp') actions.moveNotes(state.selectionNotes, 0, step);
        else if (key === 'ArrowDown') actions.moveNotes(state.selectionNotes, 0, -step);
        else if (key === 'ArrowRight') actions.moveNotes(state.selectionNotes, grid, 0);
        else actions.moveNotes(state.selectionNotes, -grid, 0);
      }
    }
  });
}

/* ------------------------------------------------------------------------- */
/* MIDI input                                                                */
/* ------------------------------------------------------------------------- */

async function initMidi() {
  if (!navigator.requestMIDIAccess) return;
  try {
    midiAccess = await navigator.requestMIDIAccess();
    const held = new Map();
    const bind = () => {
      for (const input of midiAccess.inputs.values()) {
        input.onmidimessage = (event) => {
          const [status, data1, data2] = event.data;
          const type = status & 0xf0;
          const track = currentTrack();
          if (!track || track.type !== 'instrument' || !player) return;
          if (type === 0x90 && data2 > 0) {
            player.noteOn(track.id, data1, data2 / 127).catch(() => {});
            if (state.playing && canEdit()) {
              held.set(data1, { start: localPlayhead(), velocity: data2 / 127 });
            }
          } else if (type === 0x80 || (type === 0x90 && data2 === 0)) {
            player.noteOff(track.id, data1);
            const note = held.get(data1);
            held.delete(data1);
            if (note && state.playing) {
              const now = localPlayhead();
              const duration = now > note.start ? now - note.start : Math.max(0.0625, project.settings.grid || 0.25);
              actions.addNote({
                pitch: data1,
                start: note.start,
                duration: Math.max(0.0625, duration),
                velocity: note.velocity,
              });
            }
          }
        };
      }
    };
    bind();
    midiAccess.onstatechange = bind;
    const count = [...midiAccess.inputs.values()].length;
    if (count) toast(`${count} MIDI input${count === 1 ? '' : 's'} connected — play to record into the selected pattern`);
  } catch {
    /* MIDI is optional */
  }
}

/* ------------------------------------------------------------------------- */
/* Boot                                                                      */
/* ------------------------------------------------------------------------- */

function bindTransport() {
  document.querySelectorAll('[data-t]').forEach((button) => {
    button.addEventListener('click', () => {
      const action = button.dataset.t;
      if (action === 'play') togglePlay();
      else if (action === 'stop') { player.stop(); broadcastTransport('pause', 0); }
      else if (action === 'rewind') { player.seek(0); broadcastTransport('seek', 0); }
      else if (action === 'record') toggleRecord();
      else if (action === 'loop') actions.setLoop({ enabled: !project.loop.enabled });
      else if (action === 'metro') mutate('Metronome', () => { project.settings.metronome = !project.settings.metronome; }, { render: 'transport' });
      else if (action === 'sync') {
        state.syncPlayback = !state.syncPlayback;
        renderTransport();
        toast(state.syncPlayback ? 'Transport sync on' : 'Transport sync off');
      }
    });
  });
  const bpm = byId('ms-bpm');
  bpm.addEventListener('change', () => actions.setBpm(Number(bpm.value)));
  const timesig = byId('ms-timesig');
  ['2/4', '3/4', '4/4', '5/4', '6/8', '7/8', '12/8'].forEach((value) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value;
    timesig.append(option);
  });
  timesig.addEventListener('change', () => {
    const [num, den] = timesig.value.split('/').map(Number);
    mutate('Time signature', () => { project.timeSignature = [num, den]; }, { render: 'all' });
  });
}

function bindDialogs() {
  document.querySelectorAll('[data-export-close]').forEach((button) => button.addEventListener('click', () => byId('ms-export-dialog').close()));
  document.querySelectorAll('[data-shortcuts-close]').forEach((button) => button.addEventListener('click', () => byId('ms-shortcuts-dialog').close()));
  byId('ms-export-start').addEventListener('click', startExport);
  byId('ms-export-stems').addEventListener('change', (event) => {
    byId('ms-export-format').disabled = !!event.target.checked;
  });
  byId('ms-sample-input').addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    uploadSample(file);
  });
  byId('ms-midi-input').addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    actions.importMidi(file);
  });
  const drop = byId('ms-drop');
  ['dragenter', 'dragover'].forEach((type) => drop.addEventListener(type, (event) => {
    event.preventDefault();
    drop.classList.add('is-over');
  }));
  ['dragleave', 'drop'].forEach((type) => drop.addEventListener(type, (event) => {
    event.preventDefault();
    drop.classList.remove('is-over');
  }));
  drop.addEventListener('drop', (event) => {
    const file = event.dataTransfer?.files?.[0];
    if (file) uploadSample(file);
  });
  drop.addEventListener('click', () => byId('ms-sample-input').click());
}

function startFrameLoop() {
  const loop = () => {
    const beat = player ? player.currentBeat() : 0;
    const label = positionLabel(beat);
    if (label !== lastPositionLabel) {
      lastPositionLabel = label;
      byId('ms-pos').textContent = label;
      byId('ms-status-pos').textContent = label;
    }
    playlist?.frame();
    piano?.frame();
    updateMeters();
    frameHandle = requestAnimationFrame(loop);
  };
  cancelAnimationFrame(frameHandle);
  frameHandle = requestAnimationFrame(loop);
}

function updateMeters() {
  if (!player) return;
  const master = byId('ms-mastermeter');
  if (master) {
    const level = player.masterLevel();
    const bars = master.querySelectorAll('i');
    bars.forEach((bar, index) => {
      const threshold = (index + 1) / bars.length;
      bar.style.opacity = level >= threshold * 0.92 ? '0.95' : '0.2';
      bar.style.height = `${8 + threshold * 14}px`;
    });
  }
  byId('ms-cliplight')?.classList.toggle('is-hot', player.clipsRecently?.() || false);
  document.querySelectorAll('.ms-strip[data-meter]').forEach((strip) => {
    const id = strip.dataset.meter;
    const level = id === 'master' ? player.masterLevel() : player.levelFor(id);
    const fill = strip.querySelector('.ms-strip-meter i');
    if (fill) fill.style.height = `${Math.min(100, level * 100)}%`;
  });
}

async function boot() {
  restoreLayout();
  bindTransport();
  bindMenus();
  bindDialogs();
  bindKeyboard();
  bindSplitters();

  player = new MusicPlayer({
    project,
    projectId: doc.id,
    shareToken: meta.shareToken || null,
    onState(info) {
      state.playing = !!info.playing;
      state.recording = !!info.recording;
      renderTransport();
    },
    onPosition: () => {},
    onLatency: (latency) => {
      if (Number.isFinite(latency)) byId('ms-status-latency').textContent = `${Math.round(latency * 1000)} ms`;
    },
  });
  player.metronome = !!project.settings.metronome;

  workspace = window.Workspace?.create({
    id: doc.id,
    kind: 'music',
    filename: doc.filename,
    version: doc.version,
    content: doc.content,
    canEdit,
    apply(content) {
      clearTimeout(remoteTimer);
      remoteTimer = setTimeout(() => applyContent(content, { remote: true }), 120);
    },
    collect() {
      syncProjectSettings();
      return project;
    },
  });

  playlist = new PlaylistView({
    canvas: byId('ms-lane-canvas'),
    scroll: byId('ms-lanes-scroll'),
    heads: byId('ms-track-heads'),
    getProject: () => project,
    getPlayhead: () => (player ? player.currentBeat() : 0),
    canEdit,
    onSelectTrack: (id) => actions.selectTrack(id),
    onSelectClip: (id) => actions.selectClip(id),
    onSeek: (beat) => { player.seek(beat); broadcastTransport('seek', beat); },
    onCreateClip: (trackId, beat) => actions.createClip(trackId, beat),
    onOpenClip: (clipId) => { actions.selectClip(clipId); actions.setTab('piano'); },
    onMoveClip: (id, start) => actions.moveClip(id, start),
    onResizeClip: (id, length) => actions.resizeClip(id, length),
    onToggleMute: (id) => actions.toggleMute(id),
    onToggleSolo: (id) => actions.toggleSolo(id),
    onAddTrack: () => actions.addInstrumentTrack('synth-fat-saw'),
    onZoom: (direction) => actions.zoom(direction),
    onContextMenu: (event, target) => showContextMenu(event, target),
  });

  refresh('all');
  startFrameLoop();
  initMidi();

  try {
    const response = await fetch('/api/music/library', { credentials: 'same-origin' });
    if (response.ok) {
      state.library = await response.json();
      if (state.browserTab === 'samples') renderBrowserPanel();
    }
  } catch { /* library is optional */ }

  // The collaboration client connects after common.js boots. Transport sync
  // uses its custom-message channel once it is available.
  setTimeout(() => {
    const collab = workspace?.collab;
    if (collab?.sendCustom) toast('Live collaboration ready');
  }, 1200);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && state.playing) player.pause();
  });

  // The AudioContext is created on the first play or note so opening the
  // editor stays lightweight and browsers are free to keep it untouched until
  // a real user gesture.
}

const actions = createActions({
  getProject: () => project,
  getState: () => state,
  canEdit,
  mutate,
  setState(patch) {
    Object.assign(state, patch);
    syncProjectSettings();
  },
  refresh,
  toast,
  player,
  workspace,
  getPlayhead: () => (player ? player.currentBeat() : 0),
  previewUrl,
  previewAsset,
});

syncProjectSettings();
boot();
