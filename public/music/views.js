/* Cascade Music Studio — render functions for the browser, lower panels and
 * inspector. The editor owns state and mutations; these functions only build
 * DOM and wire events to actions. */

import { EFFECT_TYPES, effectDefinition } from './effects.mjs';
import { INSTRUMENT_TYPES, DRUM_MAP, presetsFor } from './presets.mjs';
import { SCALES, GENERATOR_STYLES } from './theory.mjs';

const $ = (selector, root = document) => root.querySelector(selector);

export const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

export function renderBrowser(root, ctx) {
  const { project, state, actions, library } = ctx;
  const query = String(state.search || '').trim().toLowerCase();
  const list = root.querySelector('#ms-browser-list');
  const tabs = root.querySelector('#ms-btabs');
  tabs.querySelectorAll('[data-btab]').forEach((button) => {
    button.classList.toggle('is-on', button.dataset.btab === state.browserTab);
    button.onclick = () => actions.setBrowserTab(button.dataset.btab);
  });
  const search = root.querySelector('#ms-bsearch');
  if (search.value !== state.search) search.value = state.search;
  search.oninput = () => actions.setSearch(search.value);
  list.textContent = '';

  if (state.browserTab === 'instruments') {
    for (const type of INSTRUMENT_TYPES) {
      const presets = presetsFor(type.id).filter((preset) => !query || `${preset.name} ${preset.tags.join(' ')}`.toLowerCase().includes(query));
      if (!presets.length) continue;
      const group = document.createElement('details');
      group.className = 'ms-browser-group';
      group.open = !!query || ['piano', 'drums', 'synth'].includes(type.id);
      group.innerHTML = `<summary>${escape(type.name)} <span class="bi-badge">${presets.length}</span></summary>`;
      for (const preset of presets) {
        const row = document.createElement('div');
        row.className = 'ms-browser-item';
        row.innerHTML = `<span class="bi-name">${escape(preset.name)}<div class="bi-sub">${escape(preset.tags.join(' · '))}</div></span>
          <span class="bi-actions"><button type="button" data-add title="Add a track with this preset">+</button></span>`;
        row.addEventListener('dblclick', () => actions.addInstrumentTrack(preset.id));
        row.querySelector('[data-add]').addEventListener('click', (event) => {
          event.stopPropagation();
          actions.addInstrumentTrack(preset.id);
        });
        group.append(row);
      }
      list.append(group);
    }
    if (!list.children.length) list.innerHTML = '<div class="ms-browser-empty">No presets match that search.</div>';
    return;
  }

  if (state.browserTab === 'samples') {
    const categories = ['drums', 'loops', 'sfx'];
    const items = (library.items || []).filter((item) => !query || `${item.name} ${item.category} ${item.bpm || ''}`.toLowerCase().includes(query));
    for (const category of categories) {
      const rows = items.filter((item) => item.category === category);
      if (!rows.length) continue;
      const group = document.createElement('details');
      group.className = 'ms-browser-group';
      group.open = true;
      group.innerHTML = `<summary>${category === 'sfx' ? 'Sound effects' : category[0].toUpperCase() + category.slice(1)} <span class="bi-badge">${rows.length}</span></summary>`;
      for (const item of rows) {
        const row = document.createElement('div');
        row.className = 'ms-browser-item';
        row.innerHTML = `<span class="bi-name">${escape(item.name)}<div class="bi-sub">${item.duration.toFixed(2)}s${item.bpm ? ` · ${item.bpm} BPM` : ''} · CC0</div></span>
          <span class="bi-actions"><button type="button" data-play title="Preview">▶</button><button type="button" data-add title="Add as sampler track">+</button></span>`;
        row.querySelector('[data-play]').addEventListener('click', (event) => {
          event.stopPropagation();
          actions.previewSample(item.url);
        });
        row.querySelector('[data-add]').addEventListener('click', (event) => {
          event.stopPropagation();
          actions.addLibrarySample(item);
        });
        row.addEventListener('dblclick', () => actions.addLibrarySample(item));
        group.append(row);
      }
      list.append(group);
    }
    const attribution = document.createElement('p');
    attribution.className = 'ms-browser-empty';
    attribution.textContent = 'Starter library · original generated samples · CC0-1.0';
    list.append(attribution);
    return;
  }

  // Project files and assets
  const assets = project.assets.filter((asset) => !query || asset.name.toLowerCase().includes(query));
  if (assets.length) {
    const group = document.createElement('details');
    group.className = 'ms-browser-group';
    group.open = true;
    group.innerHTML = `<summary>Project samples <span class="bi-badge">${assets.length}</span></summary>`;
    for (const asset of assets) {
      const row = document.createElement('div');
      row.className = 'ms-browser-item';
      row.innerHTML = `<span class="bi-name">${escape(asset.name)}<div class="bi-sub">${asset.duration ? `${asset.duration.toFixed(2)}s` : 'sample'}${asset.license ? ` · ${escape(asset.license)}` : ''}</div></span>
        <span class="bi-actions"><button type="button" data-play title="Preview">▶</button><button type="button" data-add title="Add clip">+</button></span>`;
      row.querySelector('[data-play]').addEventListener('click', (event) => {
        event.stopPropagation();
        actions.previewAsset(asset.id);
      });
      row.querySelector('[data-add]').addEventListener('click', (event) => {
        event.stopPropagation();
        actions.addAudioClip(asset.id);
      });
      group.append(row);
    }
    list.append(group);
  }
  const upload = document.createElement('button');
  upload.className = 'ms-tinybtn';
  upload.type = 'button';
  upload.style.margin = '8px';
  upload.innerHTML = '<span class="lucide">+</span>Upload sample';
  upload.onclick = () => root.querySelector('#ms-sample-input').click();
  list.append(upload);
  if (!assets.length) {
    const empty = document.createElement('div');
    empty.className = 'ms-browser-empty';
    empty.textContent = 'No project samples yet. Upload audio or drop a file here.';
    list.append(empty);
  }
}

/* ------------------------------------------------------------------------- */
/* Lower panels                                                              */
/* ------------------------------------------------------------------------- */

export function renderMixer(ctx, host) {
  const { project, actions, state } = ctx;
  host.textContent = '';
  const mixer = document.createElement('div');
  mixer.className = 'ms-mixer';

  const stripFor = (options) => {
    const { id, name, sub, gain, pan, mute, solo, sends, effects, master, isReturn, meterId } = options;
    const strip = document.createElement('div');
    strip.className = `ms-strip${state.selectedTrackId === id ? ' is-on' : ''}${master ? ' is-master' : ''}${isReturn ? ' is-return' : ''}`;
    strip.dataset.meter = meterId;
    strip.innerHTML = `
      <div class="ms-strip-name" title="${escape(name)}">${escape(name)}</div>
      <div class="ms-strip-sub">${escape(sub || '')}</div>
      <div class="ms-strip-meter" title="Level"><i style="height:0%"></i><b>${master ? 'MASTER' : 'CH'}</b></div>
      <div class="ms-fader"><input type="range" min="0" max="1.4" step="0.01" value="${gain}" aria-label="${escape(name)} volume" /></div>
      <div class="ms-strip-row">
        ${master ? '' : `<button class="ms-tinybtn ${mute ? 'is-on' : ''}" type="button" data-mute>M</button><button class="ms-tinybtn ${solo ? 'is-solo' : ''}" type="button" data-solo>S</button>`}
        <span style="margin-left:auto;color:var(--ms-dim);font-size:8px" data-db>${dbLabel(gain)}</span>
      </div>
      ${master || isReturn ? '' : `<label class="ms-send">REV <input type="range" min="0" max="1" step="0.01" value="${sends?.reverb ?? 0}" data-send="reverb" /></label>
      <label class="ms-send">DLY <input type="range" min="0" max="1" step="0.01" value="${sends?.delay ?? 0}" data-send="delay" /></label>`}
      <div class="ms-fxlist">${(effects || []).map((fx, index) => `<button class="ms-fxchip${fx.enabled === false ? ' is-bypassed' : ''}" type="button" data-fx="${index}" title="${escape(effectDefinition(fx.type)?.name || fx.type)}">${escape(effectDefinition(fx.type)?.short || fx.type)}</button>`).join('') || '<span class="bi-sub">No effects</span>'}</div>
      <button class="ms-tinybtn" type="button" data-open-fx>Effects…</button>`;
    if (master) strip.querySelector('.ms-fader input').addEventListener('input', (event) => {
      actions.setMasterVolume(Number(event.target.value));
      strip.querySelector('[data-db]').textContent = dbLabel(Number(event.target.value));
    });
    else if (isReturn) strip.querySelector('.ms-fader input').addEventListener('input', (event) => {
      actions.setReturnGain(id, Number(event.target.value));
      strip.querySelector('[data-db]').textContent = dbLabel(Number(event.target.value));
    });
    else {
      strip.querySelector('.ms-fader input').addEventListener('input', (event) => {
        actions.setChannelGain(id, Number(event.target.value));
        strip.querySelector('[data-db]').textContent = dbLabel(Number(event.target.value));
      });
      strip.querySelector('[data-mute]')?.addEventListener('click', () => actions.toggleMute(id));
      strip.querySelector('[data-solo]')?.addEventListener('click', () => actions.toggleSolo(id));
      strip.querySelectorAll('[data-send]').forEach((input) => input.addEventListener('input', () => {
        actions.setSend(id, input.dataset.send, Number(input.value));
      }));
      strip.querySelector('.ms-strip-name').addEventListener('click', () => actions.selectTrack(id));
    }
    strip.querySelector('[data-open-fx]')?.addEventListener('click', () => actions.openEffects(id));
    strip.querySelectorAll('[data-fx]').forEach((button) => button.addEventListener('click', () => actions.openEffects(id, Number(button.dataset.fx))));
    mixer.append(strip);
  };

  for (const track of project.tracks) {
    const channel = project.mixer.channels[track.id] || {};
    const instrument = project.instruments.find((ins) => ins.id === track.instrumentId);
    stripFor({
      id: track.id,
      name: track.name,
      sub: instrument?.name || 'audio',
      gain: channel.gain ?? 0.8,
      mute: channel.mute,
      solo: channel.solo,
      sends: channel.sends || {},
      effects: channel.effects || [],
      meterId: track.id,
    });
  }
  for (const id of ['reverb', 'delay']) {
    const ret = project.mixer.returns[id];
    if (!ret) continue;
    stripFor({ id: `return:${id}`, name: ret.name, sub: 'return', gain: ret.gain, effects: ret.effects, isReturn: true });
  }
  stripFor({
    id: 'master',
    name: 'Master',
    sub: 'output',
    gain: project.mixer.master.volume,
    effects: project.mixer.master.effects,
    master: true,
    meterId: 'master',
  });
  host.append(mixer);
}

export function renderChannels(ctx, host) {
  const { project, actions, state } = ctx;
  host.textContent = '';
  const wrap = document.createElement('div');
  wrap.className = 'ms-channels';
  const head = document.createElement('div');
  head.className = 'ms-steps-head';
  head.innerHTML = `<span class="ms-panel-title">Channel rack</span>
    <button class="ms-tinybtn" type="button" data-add-channel>+ Instrument</button>
    <span style="margin-left:auto;color:var(--ms-dim);font-size:10px">${project.tracks.length} channels · double-click a preset in the browser to add one</span>`;
  head.querySelector('[data-add-channel]').addEventListener('click', () => actions.addInstrumentTrack('synth-fat-saw'));
  wrap.append(head);
  for (const track of project.tracks) {
    const instrument = project.instruments.find((ins) => ins.id === track.instrumentId);
    const channel = project.mixer.channels[track.id] || {};
    const patterns = project.patterns.filter((pattern) => pattern.trackId === track.id);
    const row = document.createElement('div');
    row.className = `ms-channel${track.id === state.selectedTrackId ? ' is-on' : ''}`;
    row.style.setProperty('--track-color', track.color || '#f59e0b');
    row.innerHTML = `<span class="ms-track-dot"></span>
      <div class="ms-channel-main">
        <div class="ms-channel-name">${escape(track.name)} <small>${escape(instrument?.name || (track.type === 'audio' ? 'Audio' : 'Instrument'))}</small></div>
        <div class="ms-channel-patterns">${patterns.length} pattern${patterns.length === 1 ? '' : 's'}</div>
      </div>
      ${instrument ? `<select class="ms-select" data-preset aria-label="Preset">${presetsFor(instrument.type).map((preset) => `<option value="${preset.id}"${preset.id === instrument.presetId ? ' selected' : ''}>${escape(preset.name)}</option>`).join('')}</select>` : ''}
      <label class="ms-channel-slider" title="Volume">VOL<input type="range" min="0" max="1.4" step="0.01" value="${channel.gain ?? 0.8}" data-gain /></label>
      <label class="ms-channel-slider" title="Pan">PAN<input type="range" min="-1" max="1" step="0.01" value="${channel.pan ?? 0}" data-pan /></label>
      <button class="ms-tinybtn ${channel.mute ? 'is-on' : ''}" type="button" data-mute>M</button>
      <button class="ms-tinybtn ${channel.solo ? 'is-on' : ''}" type="button" data-solo>S</button>
      <button class="ms-tinybtn" type="button" data-piano title="Edit patterns">Piano</button>
      <button class="ms-tinybtn" type="button" data-steps title="Step sequencer">Steps</button>`;
    row.addEventListener('click', (event) => {
      if (event.target.closest('button, input, select')) return;
      actions.selectTrack(track.id);
    });
    row.querySelector('[data-preset]')?.addEventListener('change', (event) => actions.changeInstrument(track.id, event.target.value));
    row.querySelector('[data-gain]').addEventListener('input', (event) => actions.setChannelGain(track.id, Number(event.target.value)));
    row.querySelector('[data-pan]').addEventListener('input', (event) => actions.setChannelPan(track.id, Number(event.target.value)));
    row.querySelector('[data-mute]').addEventListener('click', () => actions.toggleMute(track.id));
    row.querySelector('[data-solo]').addEventListener('click', () => actions.toggleSolo(track.id));
    row.querySelector('[data-piano]').addEventListener('click', () => {
      actions.selectTrack(track.id);
      actions.setTab('piano');
    });
    row.querySelector('[data-steps]').addEventListener('click', () => {
      actions.selectTrack(track.id);
      actions.setTab('steps');
    });
    wrap.append(row);
  }
  if (!project.tracks.length) wrap.insertAdjacentHTML('beforeend', '<div class="ms-steps-empty">No channels yet.</div>');
  host.append(wrap);
}

export function renderSteps(ctx, host) {
  const { project, actions, state } = ctx;
  host.textContent = '';
  const wrap = document.createElement('div');
  wrap.className = 'ms-steps';
  const track = project.tracks.find((item) => item.id === state.selectedTrackId) || project.tracks[0];
  const instrument = project.instruments.find((ins) => ins.id === track?.instrumentId);
  const patterns = project.patterns.filter((pattern) => pattern.trackId === track?.id);
  const pattern = patterns.find((p) => p.id === state.selectedPatternId) || patterns[0];
  const head = document.createElement('div');
  head.className = 'ms-steps-head';
  head.innerHTML = `
    <span class="ms-panel-title">Step sequencer</span>
    <select class="ms-select" data-pattern aria-label="Pattern">${patterns.map((item) => `<option value="${item.id}"${item.id === pattern?.id ? ' selected' : ''}>${escape(item.name)}</option>`).join('')}</select>
    <button class="ms-tinybtn" type="button" data-new-pattern>+ Pattern</button>
    ${instrument?.type === 'drums' ? `<span style="color:var(--ms-dim);font-size:10px">${pattern ? pattern.length * 4 : 0} steps</span>
    <span style="margin-left:auto;display:flex;gap:4px;align-items:center">
      <select class="ms-select" data-gen-style>${GENERATOR_STYLES.map((style) => `<option value="${style.id}">${style.label}</option>`).join('')}</select>
      <button class="ms-tinybtn" type="button" data-generate>Generate</button>
    </span>` : ''}`;
  wrap.append(head);
  head.querySelector('[data-pattern]')?.addEventListener('change', (event) => actions.selectPattern(event.target.value));
  head.querySelector('[data-new-pattern]')?.addEventListener('click', () => actions.addPattern(track?.id));
  head.querySelector('[data-generate]')?.addEventListener('click', () => actions.generateDrums(head.querySelector('[data-gen-style]').value, 1));
  if (!track) {
    wrap.insertAdjacentHTML('beforeend', '<div class="ms-steps-empty">Add a track to start.</div>');
    host.append(wrap);
    return;
  }
  if (instrument?.type !== 'drums') {
    wrap.insertAdjacentHTML('beforeend', `<div class="ms-steps-empty">The step sequencer is for drum tracks. <b>${escape(track.name)}</b> uses the piano roll.
      <div style="margin-top:10px"><button class="ms-tinybtn is-on" type="button" data-open-piano>Open piano roll</button></div></div>`);
    wrap.querySelector('[data-open-piano]')?.addEventListener('click', () => actions.setTab('piano'));
    host.append(wrap);
    return;
  }
  if (!pattern) {
    wrap.insertAdjacentHTML('beforeend', '<div class="ms-steps-empty">No pattern for this track yet.<div style="margin-top:10px"><button class="ms-tinybtn is-on" type="button" data-add>Add pattern</button></div></div>');
    wrap.querySelector('[data-add]')?.addEventListener('click', () => actions.addPattern(track.id));
    host.append(wrap);
    return;
  }
  const grid = document.createElement('div');
  grid.className = 'ms-step-grid';
  const steps = Math.round(pattern.length * 4);
  for (const drum of DRUM_MAP) {
    const row = document.createElement('div');
    row.className = 'ms-step-row';
    row.innerHTML = `<span class="ms-step-label">${escape(drum.name)}<small>${drum.pitch}</small></span>`;
    for (let step = 0; step < steps; step += 1) {
      const beat = step / 4;
      const velocity = stepVelocity(pattern, drum.pitch, beat);
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = `ms-step${step % 4 === 0 ? ' is-accent' : ''}${velocity ? ' is-on' : ''}`;
      cell.title = `${drum.name} · step ${step + 1}`;
      cell.innerHTML = velocity ? `<span>${Math.round(velocity * 9)}</span>` : '';
      cell.addEventListener('click', (event) => actions.toggleDrumStep(pattern.id, drum.pitch, beat, event.shiftKey ? 0.25 : 0.9));
      row.append(cell);
    }
    grid.append(row);
  }
  wrap.append(grid);
  host.append(wrap);
}

function stepVelocity(pattern, pitch, beat) {
  const hit = pattern.notes.find((note) => note.pitch === pitch && Math.abs(note.start - beat) < 0.0625);
  return hit ? hit.velocity : 0;
}

export function renderEffects(ctx, host) {
  const { project, actions, state } = ctx;
  host.textContent = '';
  const wrap = document.createElement('div');
  wrap.className = 'ms-effects';
  const channel = resolveChannel(project, state.effectsTarget || state.selectedTrackId || 'master');
  const title = channel.name;
  const head = document.createElement('div');
  head.className = 'ms-fx-head';
  head.innerHTML = `<h3>${escape(title)} effects</h3>
    <div class="ms-fx-actions">
      <select class="ms-select" data-add-fx aria-label="Add effect">
        <option value="">Add effect…</option>
        ${EFFECT_TYPES.map((fx) => `<option value="${fx.type}">${fx.name}</option>`).join('')}
      </select>
    </div>`;
  head.querySelector('[data-add-fx]').addEventListener('change', (event) => {
    if (!event.target.value) return;
    actions.addEffect(event.target.value);
    event.target.value = '';
  });
  wrap.append(head);
  if (!channel.effects.length) {
    wrap.insertAdjacentHTML('beforeend', '<div class="ms-fx-empty">No effects on this channel. Add an EQ, compressor, reverb or any other processor from the menu above.</div>');
    host.append(wrap);
    return;
  }
  channel.effects.forEach((fx, index) => {
    const definition = effectDefinition(fx.type);
    if (!definition) return;
    const card = document.createElement('div');
    card.className = 'ms-fx-card';
    card.innerHTML = `
      <div class="ms-fx-title">
        <input type="checkbox" ${fx.enabled !== false ? 'checked' : ''} data-enabled aria-label="Enabled" />
        <strong>${escape(definition.name)}</strong>
        <span class="badge">${escape(definition.short)}</span>
        <button class="ms-tinybtn" type="button" data-up title="Move up">↑</button>
        <button class="ms-tinybtn" type="button" data-down title="Move down">↓</button>
        <button class="ms-tinybtn" type="button" data-remove title="Remove">×</button>
      </div>
      <div class="ms-fx-params"></div>`;
    card.querySelector('[data-enabled]').addEventListener('change', (event) => actions.toggleEffect(fx.id, event.target.checked));
    card.querySelector('[data-up]').addEventListener('click', () => actions.moveEffect(fx.id, -1));
    card.querySelector('[data-down]').addEventListener('click', () => actions.moveEffect(fx.id, 1));
    card.querySelector('[data-remove]').addEventListener('click', () => actions.removeEffect(fx.id));
    const params = card.querySelector('.ms-fx-params');
    for (const param of definition.params) {
      const wrapParam = document.createElement('div');
      wrapParam.className = 'ms-fx-param';
      if (param.type === 'boolean') {
        wrapParam.innerHTML = `<label>${escape(param.label)}<b>${fx.params[param.key] ? 'on' : 'off'}</b></label>
          <input type="checkbox" ${fx.params[param.key] ? 'checked' : ''} data-param="${param.key}" />`;
      } else {
        const value = Number(fx.params[param.key]);
        wrapParam.innerHTML = `<label>${escape(param.label)}<b>${formatParam(value, param)}</b></label>
          <div class="row">
            <input type="range" min="${param.min}" max="${param.max}" step="${param.step || 0.01}" value="${value}" data-param="${param.key}" />
            <button class="ms-fx-automate" type="button" data-automate="${param.key}" title="Automate this parameter">A</button>
          </div>`;
      }
      const input = wrapParam.querySelector('[data-param]');
      input.addEventListener('input', () => {
        const value = input.type === 'checkbox' ? input.checked : Number(input.value);
        actions.setEffectParam(fx.id, param.key, value);
        const label = wrapParam.querySelector('label b');
        if (label) label.textContent = param.type === 'boolean' ? (value ? 'on' : 'off') : formatParam(value, param);
      });
      wrapParam.querySelector('[data-automate]')?.addEventListener('click', () => actions.automateEffect(fx.id, param.key));
      params.append(wrapParam);
    }
    wrap.append(card);
    void index;
  });
  host.append(wrap);
}

function resolveChannel(project, id) {
  if (id === 'master') return { name: 'Master', effects: project.mixer.master.effects };
  if (id === 'return:reverb') return { name: 'Reverb return', effects: project.mixer.returns.reverb.effects };
  if (id === 'return:delay') return { name: 'Delay return', effects: project.mixer.returns.delay.effects };
  const track = project.tracks.find((item) => item.id === id) || project.tracks[0];
  const channel = project.mixer.channels[track?.id];
  return { name: track ? `${track.name} — ${track.instrumentId ? 'instrument' : 'audio'}` : 'Channel', effects: channel?.effects || [] };
}

export function formatParam(value, param) {
  if (param.unit === 'Hz') return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : `${Math.round(value)}`;
  if (param.unit === 'dB') return `${value > 0 ? '+' : ''}${Number(value).toFixed(1)}`;
  if (param.unit === 's') return `${Number(value).toFixed(2)}s`;
  if (param.unit === 'beats') return `${Number(value).toFixed(2)}`;
  if (Number.isInteger(Number(param.step))) return String(Math.round(value));
  return Number(value).toFixed(2);
}

function dbLabel(gain) {
  const value = Number(gain) || 0;
  if (value <= 0.0001) return '−∞';
  const db = 20 * Math.log10(value);
  return `${db > 0 ? '+' : ''}${db.toFixed(1)}`;
}

/* ------------------------------------------------------------------------- */
/* Inspector                                                                 */
/* ------------------------------------------------------------------------- */

export function renderInspector(root, ctx) {
  const { project, state, actions, canEdit } = ctx;
  const host = root.querySelector('#ms-inspector-body');
  host.textContent = '';
  const section = (title) => {
    const node = document.createElement('div');
    node.className = 'ms-inspector-section';
    node.innerHTML = `<h4>${escape(title)}</h4>`;
    host.append(node);
    return node;
  };
  const field = (parent, label, inputHtml) => {
    const row = document.createElement('label');
    row.className = 'ms-field';
    row.innerHTML = `<span>${escape(label)}</span>${inputHtml}`;
    parent.append(row);
    return row;
  };

  const projectSection = section('Project');
  const nameField = field(projectSection, 'Name', `<input class="ms-input" type="text" maxlength="120" value="${escape(project.name)}" data-project-name />`);
  nameField.querySelector('input').addEventListener('change', (event) => actions.setProjectName(event.target.value));
  const transportGrid = document.createElement('div');
  transportGrid.className = 'ms-inspector-grid';
  transportGrid.innerHTML = `
    <label class="ms-field"><span>Tempo</span><input class="ms-input" type="number" min="20" max="999" step="0.1" value="${project.bpm}" data-bpm /></label>
    <label class="ms-field"><span>Swing</span><input class="ms-input" type="number" min="0" max="0.75" step="0.01" value="${project.swing}" data-swing /></label>
    <label class="ms-field"><span>Key</span><select class="ms-select" data-key>${['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'].map((key) => `<option${key === (project.settings.key || 'A') ? ' selected' : ''}>${key}</option>`).join('')}</select></label>
    <label class="ms-field"><span>Scale</span><select class="ms-select" data-scale>${Object.keys(SCALES).map((scale) => `<option value="${scale}"${scale === (project.settings.scale || 'minor') ? ' selected' : ''}>${scale}</option>`).join('')}</select></label>`;
  projectSection.append(transportGrid);
  transportGrid.querySelector('[data-bpm]').addEventListener('change', (event) => actions.setBpm(Number(event.target.value)));
  transportGrid.querySelector('[data-swing]').addEventListener('change', (event) => actions.setSwing(Number(event.target.value)));
  transportGrid.querySelector('[data-key]').addEventListener('change', (event) => actions.setScaleSetting(event.target.value, project.settings.scale || 'minor'));
  transportGrid.querySelector('[data-scale]').addEventListener('change', (event) => actions.setScaleSetting(project.settings.key || 'A', event.target.value));

  const loopSection = section('Loop');
  loopSection.innerHTML += `
    <label class="check" style="margin-bottom:6px"><input type="checkbox" data-loop ${project.loop.enabled ? 'checked' : ''} /> Loop enabled</label>
    <div class="ms-inspector-grid">
      <label class="ms-field"><span>Start</span><input class="ms-input" type="number" min="0" step="0.25" value="${project.loop.start}" data-loop-start /></label>
      <label class="ms-field"><span>End</span><input class="ms-input" type="number" min="1" step="0.25" value="${project.loop.end}" data-loop-end /></label>
    </div>`;
  loopSection.querySelector('[data-loop]').addEventListener('change', (event) => actions.setLoop({ enabled: event.target.checked }));
  loopSection.querySelector('[data-loop-start]').addEventListener('change', (event) => actions.setLoop({ start: Number(event.target.value) }));
  loopSection.querySelector('[data-loop-end]').addEventListener('change', (event) => actions.setLoop({ end: Number(event.target.value) }));

  const selectedPattern = project.patterns.find((pattern) => pattern.id === state.selectedPatternId);
  const selectedNotes = selectedPattern
    ? selectedPattern.notes.filter((note) => (state.selectionNotes || []).includes(note.id))
    : [];
  if (selectedNotes.length) {
    const notesSection = section(`Notes · ${selectedNotes.length}`);
    const notes = selectedNotes;
    const first = notes[0];
    field(notesSection, 'Pitch', `<input class="ms-input" type="number" min="0" max="127" value="${first.pitch}" data-note-pitch />`);
    field(notesSection, 'Velocity', `<input class="ms-input" type="number" min="0.05" max="1" step="0.01" value="${first.velocity.toFixed(2)}" data-note-velocity />`);
    field(notesSection, 'Start', `<input class="ms-input" type="number" min="0" step="0.0625" value="${first.start}" data-note-start />`);
    field(notesSection, 'Duration', `<input class="ms-input" type="number" min="0.0625" step="0.0625" value="${first.duration}" data-note-duration />`);
    const tools = document.createElement('div');
    tools.className = 'ms-fx-actions';
    tools.innerHTML = '<button class="ms-tinybtn" type="button" data-q>Quantize</button><button class="ms-tinybtn" type="button" data-trans-up>+12</button><button class="ms-tinybtn" type="button" data-trans-down>−12</button><button class="ms-tinybtn" type="button" data-note-del>Delete</button>';
    notesSection.append(tools);
    notesSection.querySelector('[data-note-pitch]').addEventListener('change', (event) => actions.updateSelectedNotes({ pitch: Number(event.target.value) }));
    notesSection.querySelector('[data-note-velocity]').addEventListener('change', (event) => actions.updateSelectedNotes({ velocity: Number(event.target.value) }));
    notesSection.querySelector('[data-note-start]').addEventListener('change', (event) => actions.updateSelectedNotes({ start: Number(event.target.value) }));
    notesSection.querySelector('[data-note-duration]').addEventListener('change', (event) => actions.updateSelectedNotes({ duration: Number(event.target.value) }));
    notesSection.querySelector('[data-q]').addEventListener('click', () => actions.quantizeSelected());
    notesSection.querySelector('[data-trans-up]').addEventListener('click', () => actions.transposeSelected(12));
    notesSection.querySelector('[data-trans-down]').addEventListener('click', () => actions.transposeSelected(-12));
    notesSection.querySelector('[data-note-del]').addEventListener('click', () => actions.deleteSelectedNotes());
  }

  const clip = project.clips.find((item) => item.id === (state.selectedClipId || project.settings.selectedClipId));
  if (clip) {
    const clipSection = section('Clip');
    const pattern = project.patterns.find((item) => item.id === clip.patternId);
    field(clipSection, 'Name', `<input class="ms-input" type="text" maxlength="80" value="${escape(clip.name || pattern?.name || 'Clip')}" data-clip-name />`);
    field(clipSection, 'Start (beats)', `<input class="ms-input" type="number" min="0" step="0.0625" value="${clip.start}" data-clip-start />`);
    field(clipSection, 'Length (beats)', `<input class="ms-input" type="number" min="0.25" step="0.0625" value="${clip.length}" data-clip-length />`);
    if (clip.assetId) {
      field(clipSection, 'Trim from (s)', `<input class="ms-input" type="number" min="0" step="0.01" value="${clip.offset || 0}" data-clip-offset />`);
      field(clipSection, 'Pitch (semitones)', `<input class="ms-input" type="number" min="-24" max="24" step="1" value="${clip.pitch}" data-clip-pitch />`);
      field(clipSection, 'Stretch', `<input class="ms-input" type="number" min="0.25" max="4" step="0.01" value="${clip.stretch}" data-clip-stretch />`);
    }
    const tools = document.createElement('div');
    tools.className = 'ms-fx-actions';
    tools.innerHTML = '<button class="ms-tinybtn" type="button" data-dup>Duplicate</button><button class="ms-tinybtn" type="button" data-split>Split at playhead</button><button class="ms-tinybtn" type="button" data-del>Delete</button>';
    clipSection.append(tools);
    clipSection.querySelector('[data-clip-name]').addEventListener('change', (event) => actions.updateClip(clip.id, { name: event.target.value }));
    clipSection.querySelector('[data-clip-start]').addEventListener('change', (event) => actions.updateClip(clip.id, { start: Number(event.target.value) }));
    clipSection.querySelector('[data-clip-length]').addEventListener('change', (event) => actions.updateClip(clip.id, { length: Number(event.target.value) }));
    clipSection.querySelector('[data-clip-offset]')?.addEventListener('change', (event) => actions.updateClip(clip.id, { offset: Number(event.target.value) }));
    clipSection.querySelector('[data-clip-pitch]')?.addEventListener('change', (event) => actions.updateClip(clip.id, { pitch: Number(event.target.value) }));
    clipSection.querySelector('[data-clip-stretch]')?.addEventListener('change', (event) => actions.updateClip(clip.id, { stretch: Number(event.target.value) }));
    clipSection.querySelector('[data-dup]').addEventListener('click', () => actions.duplicateClip(clip.id));
    clipSection.querySelector('[data-split]').addEventListener('click', () => actions.splitClip(clip.id));
    clipSection.querySelector('[data-del]').addEventListener('click', () => actions.deleteClip(clip.id));
  }

  const track = project.tracks.find((item) => item.id === (state.selectedTrackId || project.settings.selectedTrackId));
  if (track) {
    const instrument = project.instruments.find((ins) => ins.id === track.instrumentId);
    const trackSection = section(`Track · ${track.name}`);
    field(trackSection, 'Name', `<input class="ms-input" type="text" maxlength="80" value="${escape(track.name)}" data-track-name />`);
    trackSection.querySelector('[data-track-name]').addEventListener('change', (event) => actions.renameTrack(track.id, event.target.value));
    if (instrument) {
      const presetOptions = presetsFor(instrument.type).map((preset) => `<option value="${preset.id}"${preset.id === instrument.presetId ? ' selected' : ''}>${escape(preset.name)}</option>`).join('');
      field(trackSection, 'Preset', `<select class="ms-select" data-preset>${presetOptions}</select>`);
      trackSection.querySelector('[data-preset]').addEventListener('change', (event) => actions.changeInstrument(track.id, event.target.value));
      const params = instrument.params;
      const paramGrid = document.createElement('div');
      paramGrid.className = 'ms-inspector-grid';
      paramGrid.innerHTML = `
        <label class="ms-field"><span>Level</span><input class="ms-input" type="number" min="0" max="2" step="0.01" value="${params.level}" data-ins-level /></label>
        <label class="ms-field"><span>Filter</span><input class="ms-input" type="number" min="40" max="20000" step="10" value="${Math.round(params.filter.cutoff)}" data-ins-cutoff /></label>
        <label class="ms-field"><span>Attack</span><input class="ms-input" type="number" min="0" max="4" step="0.01" value="${params.env.attack}" data-ins-attack /></label>
        <label class="ms-field"><span>Release</span><input class="ms-input" type="number" min="0.01" max="8" step="0.01" value="${params.env.release}" data-ins-release /></label>`;
      trackSection.append(paramGrid);
      paramGrid.querySelector('[data-ins-level]').addEventListener('change', (event) => actions.setInstrumentParam(track.id, 'level', Number(event.target.value)));
      paramGrid.querySelector('[data-ins-cutoff]').addEventListener('change', (event) => actions.setInstrumentParam(track.id, 'filter.cutoff', Number(event.target.value)));
      paramGrid.querySelector('[data-ins-attack]').addEventListener('change', (event) => actions.setInstrumentParam(track.id, 'env.attack', Number(event.target.value)));
      paramGrid.querySelector('[data-ins-release]').addEventListener('change', (event) => actions.setInstrumentParam(track.id, 'env.release', Number(event.target.value)));
      if (instrument.type === 'drums') {
        field(trackSection, 'Drum tune', `<input class="ms-input" type="number" min="0" max="1" step="0.01" value="${params.drums.tone}" data-drum-tone />`);
        trackSection.querySelector('[data-drum-tone]').addEventListener('change', (event) => actions.setInstrumentParam(track.id, 'drums.tone', Number(event.target.value)));
      }
      if (instrument.type === 'sampler') {
        const assets = project.assets.map((asset) => `<option value="${asset.id}"${asset.id === params.sampler.assetId ? ' selected' : ''}>${escape(asset.name)}</option>`).join('');
        field(trackSection, 'Sample', `<select class="ms-select" data-sample><option value="">None</option>${assets}</select>`);
        trackSection.querySelector('[data-sample]').addEventListener('change', (event) => actions.setSamplerAsset(track.id, event.target.value || null));
      }
    }
  }

  const automationSection = section('Automation');
  const targets = project.automation;
  automationSection.innerHTML += targets.length
    ? `<div class="ms-automation-list">${targets.map((lane) => `<div class="ms-automation-row" data-auto-focus="${lane.target}"><span title="${escape(lane.target)}">${escape(automationLabel(project, lane.target))}</span><small>${lane.points.length} pts</small><button type="button" data-auto-remove="${lane.id}" title="Remove">×</button></div>`).join('')}</div>`
    : '<p class="ms-inspector-note">No automation. Use the A button on an effect parameter, or add track volume automation below.</p>';
  automationSection.querySelectorAll('[data-auto-remove]').forEach((button) => button.addEventListener('click', () => actions.removeAutomation(button.dataset.autoRemove)));
  automationSection.querySelectorAll('[data-auto-focus]').forEach((row) => row.addEventListener('click', (event) => {
    if (event.target.closest('button')) return;
    actions.selectAutomation(row.dataset.autoFocus);
  }));
  const focusLane = project.automation.find((lane) => lane.target === state.automationFocus) || project.automation[0] || null;
  if (focusLane) {
    const editor = document.createElement('div');
    editor.style.marginTop = '8px';
    const points = focusLane.points.slice(0, 32);
    editor.innerHTML = `<div style="display:flex;align-items:center;gap:6px;margin-bottom:4px"><strong style="flex:1;font-size:10px;color:var(--ms-muted)">${escape(automationLabel(project, focusLane.target))}</strong><button class="ms-tinybtn" type="button" data-point-add>+ Point at playhead</button></div>
      <div class="ms-automation-list">${points.map((point, index) => `<div class="ms-automation-row" data-point="${index}">
        <input class="ms-input" style="width:56px;height:22px" type="number" min="0" step="0.25" value="${point.t}" data-point-time aria-label="Time" />
        <input class="ms-input" style="width:62px;height:22px" type="number" step="0.01" value="${point.value}" data-point-value aria-label="Value" />
        ${index ? `<button type="button" data-point-remove="${index}" title="Remove point">×</button>` : '<span style="width:12px"></span>'}
      </div>`).join('')}</div>`;
    editor.querySelector('[data-point-add]')?.addEventListener('click', () => actions.addAutomationPoint(focusLane.id));
    editor.querySelectorAll('[data-point]').forEach((row) => {
      const index = Number(row.dataset.point);
      const commit = () => {
        const next = focusLane.points.map((point, pointIndex) => pointIndex === index ? {
          ...point,
          t: Number(row.querySelector('[data-point-time]').value),
          value: Number(row.querySelector('[data-point-value]').value),
        } : point);
        actions.setAutomationPoints(focusLane.id, next);
      };
      row.querySelector('[data-point-time]')?.addEventListener('change', commit);
      row.querySelector('[data-point-value]')?.addEventListener('change', commit);
      row.querySelector('[data-point-remove]')?.addEventListener('click', () => actions.removeAutomationPoint(focusLane.id, index));
    });
    automationSection.append(editor);
  }
  if (track) {
    const quick = document.createElement('div');
    quick.className = 'ms-fx-actions';
    quick.style.marginTop = '7px';
    quick.innerHTML = `<button class="ms-tinybtn" type="button" data-auto-volume>Automate ${escape(track.name)} volume</button>
      <button class="ms-tinybtn" type="button" data-auto-pan>Automate pan</button>`;
    quick.querySelector('[data-auto-volume]').addEventListener('click', () => actions.automateTrack(track.id, 'volume'));
    quick.querySelector('[data-auto-pan]').addEventListener('click', () => actions.automateTrack(track.id, 'pan'));
    automationSection.append(quick);
  }

  if (!canEdit) {
    host.insertAdjacentHTML('afterbegin', '<p class="ms-inspector-note">You have read-only access. Playback and export are available; editing is disabled.</p>');
  }
}

function automationLabel(project, target) {
  if (target === 'master.volume') return 'Master volume';
  const track = project.tracks.find((item) => target.startsWith(`track.${item.id}.`));
  if (track) return `${track.name} · ${target.split('.').pop()}`;
  const match = /^effect\.([^.]+)\.(.+)$/.exec(target);
  if (match) {
    for (const channel of Object.values(project.mixer.channels)) {
      const fx = (channel.effects || []).find((item) => item.id === match[1]);
      if (fx) return `${fx.type} · ${match[2]}`;
    }
    for (const id of ['reverb', 'delay']) {
      const fx = (project.mixer.returns[id]?.effects || []).find((item) => item.id === match[1]);
      if (fx) return `${project.mixer.returns[id].name} · ${match[2]}`;
    }
    const fx = (project.mixer.master.effects || []).find((item) => item.id === match[1]);
    if (fx) return `Master · ${fx.type} ${match[2]}`;
  }
  const ins = /^instrument\.([^.]+)\.(.+)$/.exec(target);
  if (ins) {
    const instrument = project.instruments.find((item) => item.id === ins[1]);
    if (instrument) return `${instrument.name} · ${ins[2]}`;
  }
  return target;
}

export { stepVelocity, resolveChannel, dbLabel };
