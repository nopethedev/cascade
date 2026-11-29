/* Cascade block editor — a hand-built Blockly-style workspace.
 *
 * Deliberately not Blockly: the workspace renders the project's own block
 * registry, keeps the graph as the source of truth and shares its converter
 * (./model.mjs) with the server tests. Blocks are DOM elements with drawn SVG
 * puzzle paths; dragging uses pointer events with drop targets, so it also
 * works with touch and pen input.
 */
import {
  blocksFromGraph, graphFromBlocks, paletteGroups, controlLayout, dataPins,
  createBlock, cloneBlockDeep, walkBlocks, isReporter, defCategory, blockShape,
} from './model.mjs';

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const asArray = (value) => (Array.isArray(value) ? value : []);
const SYNTHETIC = /^(ref_|jump_|unknown_|deep_|blk_)/;

/* Blockly's classic theme is built from evenly saturated hues. */
const CATEGORY_HUES = {
  Events: 330, Commands: 290, Messages: 210, Components: 160, Guild: 20,
  Members: 330, Threads: 160, Voice: 230, Automod: 0, Runtime: 260,
  Integrations: 45, Music: 195, Database: 120, Data: 120, AI: 290,
  Logic: 210, Scripts: 45, Testing: 20,
  Lifecycle: 330, Physics: 230, UI: 160, Input: 210, Animation: 290,
  Transform: 260, Object: 20, Audio: 195, Camera: 45, Movement: 120,
  '3D Physics': 230, '3D Transform': 260, '3D Math': 230, '3D Camera': 45,
  '3D Object': 20, '3D Animation': 290, '3D Audio': 195, '3D Effects': 160,
  '3D Game': 120,
};

function hsvToHex(hue, saturation = 0.45, value = 0.65 * 255) {
  const sextant = Math.floor(hue / 60);
  const remainder = hue / 60 - sextant;
  const val1 = value * (1 - saturation);
  const val2 = value * (1 - saturation * remainder);
  const val3 = value * (1 - saturation * (1 - remainder));
  let red = value; let green = value; let blue = value;
  switch (sextant) {
    case 1: red = val2; green = value; blue = val1; break;
    case 2: red = val1; green = value; blue = val3; break;
    case 3: red = val1; green = val2; blue = value; break;
    case 4: red = val3; green = val1; blue = value; break;
    case 5: red = value; green = val1; blue = val2; break;
    default: red = value; green = val3; blue = val1;
  }
  return `#${[red, green, blue].map((part) => Math.floor(part).toString(16).padStart(2, '0')).join('')}`;
}

function blend(hex, towards, factor) {
  const from = hex.replace('#', '').match(/../g).map((part) => parseInt(part, 16));
  const to = towards.replace('#', '').match(/../g).map((part) => parseInt(part, 16));
  return `#${from.map((part, index) => Math.round(part + (to[index] - part) * factor).toString(16).padStart(2, '0')).join('')}`;
}

function themeFor(def) {
  const hue = CATEGORY_HUES[defCategory(def)] ?? 230;
  const primary = hsvToHex(hue);
  return { primary, dark: blend(primary, '#000000', 0.35) };
}

/* Blockly geometry: 8px corners, 15 × 4px puzzle notch, 8px from the left. */
const R = 8;
const NW = 15;
const NH = 4;
const NX = 8;

function statementPath(w, h, { notch = true, tab = true, squareBottom = false } = {}) {
  const bodyH = h - (tab ? NH : 0);
  const br = squareBottom ? 0 : R;
  let d = `M ${R} 0`;
  if (notch) d += ` H ${NX} V ${NH} H ${NX + NW} V 0`;
  d += ` H ${Math.max(R, w - R)} Q ${w} 0 ${w} ${R} V ${Math.max(R, bodyH - br)}`;
  if (br) d += ` Q ${w} ${bodyH} ${w - br} ${bodyH}`;
  else d += ` V ${bodyH} H 0 V ${R} Q 0 0 ${R} 0 Z`;
  if (br) {
    if (tab) d += ` H ${NX + NW} V ${h} H ${NX} V ${bodyH}`;
    d += ` H ${br} Q 0 ${bodyH} 0 ${bodyH - br} V ${R} Q 0 0 ${R} 0 Z`;
  }
  return d;
}

function controlTopPath(w, h) {
  const bodyH = h;
  let d = `M ${R} 0 H ${NX} V ${NH} H ${NX + NW} V 0 H ${Math.max(R, w - R)} Q ${w} 0 ${w} ${R} V ${bodyH} H 0 V ${R} Q 0 0 ${R} 0 Z`;
  return d;
}

function bottomPath(w, h) {
  const bodyH = h - NH;
  return `M 0 0 H ${w} V ${bodyH - R} Q ${w} ${bodyH} ${w - R} ${bodyH} H ${NX + NW} V ${h} H ${NX} V ${bodyH} H ${R} Q 0 ${bodyH} 0 ${bodyH - R} Z`;
}

function hatPath(w, h, tab = true) {
  const bodyH = h - (tab ? NH : 0);
  const top = `M 0 ${R + 8} C 0 2, 8 0, 20 0 H ${Math.max(R, w - R)} Q ${w} 0 ${w} ${R}`;
  if (!tab) return `${top} V ${bodyH} H 0 V ${R + 8} Z`;
  return `${top} V ${bodyH - R} Q ${w} ${bodyH} ${w - R} ${bodyH} H ${NX + NW} V ${h} H ${NX} V ${bodyH} H ${R} Q 0 ${bodyH} 0 ${bodyH - R} V ${R + 8} Z`;
}

function reporterPath(w, h) {
  const mid = h / 2;
  return `M ${R} 0 H ${w - R} Q ${w} 0 ${w} ${R} V ${mid - 7} L ${w - 3} ${mid - 2} V ${mid + 2} L ${w} ${mid + 7} V ${h - R} Q ${w} ${h} ${w - R} ${h} H ${R} Q 0 ${h} 0 ${h - R} V ${R} Q 0 0 ${R} 0 Z`;
}

function pathFor(shape, w, h) {
  if (shape === 'hat') return hatPath(w, h, true);
  if (shape === 'hat-control-top') return hatPath(w, h, false);
  if (shape === 'control-top') return controlTopPath(w, h);
  if (shape === 'bottom') return bottomPath(w, h);
  if (shape === 'reporter') return reporterPath(w, h);
  return statementPath(w, h);
}

export function createBlockEditor(options) {
  const {
    host, profile = 'flow', getDefs, getDef, newId,
    onApply = () => {}, onBeforeEdit = () => {}, onStatus = () => {}, readOnly = false,
  } = options;

  let stacks = [];
  let warnings = [];
  let removed = new Set();
  let selectedId = null;
  let activeCategory = null;
  let signature = '';
  let applying = false;
  let applyTimer = 0;
  let drag = null;
  let pan = null;
  let zoom = 1;

  host.classList.add('blk-host');
  host.innerHTML = `
    <div class="blk-shell">
      <aside class="blk-toolbox" aria-label="Block toolbox">
        <div class="blk-cats" data-blk="cats"></div>
      </aside>
      <div class="blk-flyout" data-blk="flyout" hidden>
        <div class="blk-flyout-items" data-blk="flyout-items"></div>
      </div>
      <div class="blk-workspace">
        <div class="blk-canvas" data-blk="canvas" tabindex="0">
          <div class="blk-stacks" data-blk="stacks"></div>
        </div>
        <div class="blk-controls">
          <div class="blk-zoom">
            <button type="button" data-blk="zoom-in" title="Zoom in">+</button>
            <button type="button" data-blk="zoom-out" title="Zoom out">−</button>
            <button type="button" data-blk="zoom-reset" title="Center workspace"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/></svg></button>
          </div>
          <div class="blk-trash" data-blk="trash" data-trash aria-label="Delete blocks">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3h6l1 2h4v2H4V5h4l1-2Zm-2 6h10l-1 12H8L7 9Zm3 2v8h1v-8h-1Zm3 0v8h1v-8h-1Z"/></svg>
          </div>
        </div>
        <div class="blk-status" data-blk="status" hidden></div>
      </div>
    </div>`;

  const $ = (name) => host.querySelector(`[data-blk="${name}"]`);
  const canvas = $('canvas');
  const stacksHost = $('stacks');
  const catsHost = $('cats');
  const flyout = $('flyout');
  const flyoutItems = $('flyout-items');
  const statusEl = $('status');
  const trashEl = $('trash');
  const controlsEl = host.querySelector('.blk-controls');

  /* ---------------------------------------------------------------------- */
  /* Registry helpers                                                       */
  /* ---------------------------------------------------------------------- */

  function defs() {
    return asArray(typeof getDefs === 'function' ? getDefs() : getDefs);
  }
  function def(type) {
    return (typeof getDef === 'function' ? getDef(type) : null) || defs().find((item) => item.type === type) || null;
  }
  function status(text) {
    statusEl.textContent = text;
    onStatus(text);
  }

  function locate(id) {
    let found = null;
    const visitSocket = (block, owner, pin) => {
      if (!block) return false;
      if (block.id === id) { found = { block, list: null, index: -1, owner, slotId: null, socketPin: pin }; return true; }
      for (const [childPin, socket] of Object.entries(block.inputs || {})) {
        if (socket?.block && visitSocket(socket.block, block, childPin)) return true;
      }
      return false;
    };
    const visitList = (list, owner, slotId) => {
      for (let index = 0; index < list.length; index += 1) {
        const block = list[index];
        if (block.id === id) { found = { block, list, index, owner, slotId }; return true; }
        for (const [pin, socket] of Object.entries(block.inputs || {})) {
          if (socket?.block && visitSocket(socket.block, block, pin)) return true;
        }
        for (const [slot, childList] of Object.entries(block.slots || {})) {
          if (visitList(asArray(childList), block, slot)) return true;
        }
      }
      return false;
    };
    for (const stack of stacks) if (visitList(stack, null, null)) break;
    return found;
  }

  function eachBlock(list, visit, owner = null, slotId = null) {
    for (const block of asArray(list)) {
      visit(block, owner, slotId);
      for (const [pin, socket] of Object.entries(block.inputs || {})) {
        if (socket?.block) eachBlock([socket.block], visit, block, pin);
      }
      for (const [slot, children] of Object.entries(block.slots || {})) eachBlock(children, visit, block, slot);
    }
  }

  function nodeIdsIn(block) {
    const ids = [];
    walkBlocks([block], (item) => {
      if (item?.id && !SYNTHETIC.test(item.id) && !item.ref) ids.push(item.id);
    });
    return ids;
  }

  /* ---------------------------------------------------------------------- */
  /* Rendering                                                              */
  /* ---------------------------------------------------------------------- */

  function renderToolbox() {
    const groups = paletteGroups(defs(), profile);
    if (activeCategory && !groups.some((group) => group.category === activeCategory)) activeCategory = null;
    catsHost.innerHTML = groups.map((group) => {
      const active = group.category === activeCategory;
      const theme = themeFor({ category: group.category });
      return `<button type="button" class="blk-cat-head ${active ? 'on' : ''}" data-blk="cat-toggle" data-cat="${esc(group.category)}" style="--blk:${theme.primary}">
        <i class="blk-cat-swatch"></i><span>${esc(group.category)}</span>
      </button>`;
    }).join('');
    renderFlyout(groups);
  }

  function renderFlyout(groups = paletteGroups(defs(), profile)) {
    const group = groups.find((item) => item.category === activeCategory);
    if (!group) { flyout.hidden = true; flyoutItems.innerHTML = ''; return; }
    flyout.hidden = false;
    flyoutItems.innerHTML = group.items.map((item) => {
      const theme = themeFor(item);
      return `<button type="button" class="blk-tool" data-tool="${esc(item.type)}" title="${esc(item.description || item.title)}"
        style="--blk:${theme.primary};--blk-dark:${theme.dark}"><span>${esc(item.title)}</span></button>`;
    }).join('') || '<div class="blk-tool-empty">No blocks here.</div>';
  }

  function renderBlock(block, owner, slotId) {
    if (!block) return '';
    if (block.shape === 'jump') {
      return `<div class="blk-jump" data-block="${esc(block.id)}"><span>↪</span> ${esc(def(block.type)?.title || block.type)}</div>`;
    }
    const definition = def(block.type);
    if (!definition) return `<div class="blk-unknown" data-block="${esc(block.id)}">Unknown block: ${esc(block.type)}</div>`;
    const theme = themeFor(definition);
    const isHat = block.shape === 'hat';
    const isReporterBlock = block.shape === 'reporter';
    const layout = controlLayout(definition, profile);
    const slotDefs = layout?.slots || (Object.keys(block.slots || {}).length ? [{ id: 'next', label: '' }] : []);
    const hasSlots = slotDefs.length > 0;
    const title = block.ref ? `${definition.title} · ${block.outPin || ''}` : definition.title;
    const selected = block.id === selectedId;
    const classes = ['blk-block', isReporterBlock ? 'blk-reporter' : 'blk-statement', isHat ? 'blk-hat' : '', hasSlots ? 'blk-control' : '', selected ? 'blk-selected' : ''].filter(Boolean).join(' ');

    const fields = asArray(definition.fields).filter((field) => !field.hidden).map((field) => renderField(block, field)).join('');
    const inputPins = dataPins(definition, 'inputs').filter((pin) => !asArray(definition.fields).some((field) => field.key === pin.id));
    const sockets = inputPins.map((pin) => {
      const socket = block.inputs?.[pin.id];
      return `<span class="blk-input"><span class="blk-label">${esc(pin.label || pin.id)}</span>
        <span class="blk-socket ${socket?.block ? 'filled' : ''}" data-socket="${esc(block.id)}:${esc(pin.id)}" title="${esc(pin.type || 'any')}">
          ${socket?.block ? renderBlock(socket.block, block, pin.id) : '<span class="blk-socket-empty"></span>'}
        </span></span>`;
    }).join('');

    const topShape = isReporterBlock ? 'reporter' : isHat ? (hasSlots ? 'hat-control-top' : 'hat') : hasSlots ? 'control-top' : 'top';
    const top = `<div class="blk-top blk-surface" data-shape="${topShape}" style="--blk:${theme.primary};--blk-dark:${theme.dark}">
      <svg class="blk-shape" aria-hidden="true"></svg>
      <div class="blk-row">
        <span class="blk-title">${esc(title)}</span>
        ${fields}${sockets}
      </div>
    </div>`;

    if (!hasSlots) {
      return `<div class="${classes}" data-block="${esc(block.id)}" style="--blk:${theme.primary};--blk-dark:${theme.dark}">${top}</div>`;
    }

    const slots = slotDefs.map((slot, index) => `
      <div class="blk-slot">
        ${index > 0 && slot.label ? `<div class="blk-slot-label" style="--blk:${theme.primary};--blk-dark:${theme.dark}"><span>${esc(slot.label)}</span></div>` : ''}
        <div class="blk-slot-body">
          <div class="blk-arm" style="--blk:${theme.primary};--blk-dark:${theme.dark}"></div>
          <div class="blk-stack" data-list="slot:${esc(block.id)}:${esc(slot.id)}">
            ${asArray(block.slots?.[slot.id]).map((child) => renderBlock(child, block, slot.id)).join('')}
          </div>
          <div class="blk-arm blk-arm-right" style="--blk:${theme.primary};--blk-dark:${theme.dark}"></div>
        </div>
      </div>`).join('');

    return `<div class="${classes}" data-block="${esc(block.id)}" style="--blk:${theme.primary};--blk-dark:${theme.dark}">
      ${top}
      <div class="blk-slots">${slots}</div>
      <div class="blk-bottom blk-surface" data-shape="bottom" style="--blk:${theme.primary};--blk-dark:${theme.dark}"><svg class="blk-shape" aria-hidden="true"></svg></div>
    </div>`;
  }

  function renderField(block, field) {
    const value = block.fields?.[field.key] ?? field.default ?? '';
    const label = field.label && field.label !== field.key ? `<span class="blk-label">${esc(field.label)}</span>` : '';
    if (field.type === 'checkbox') {
      return `<label class="blk-field blk-check">${label}<input type="checkbox" data-field="${esc(block.id)}:${esc(field.key)}" ${value ? 'checked' : ''} ${readOnly ? 'disabled' : ''} /></label>`;
    }
    if (field.type === 'select') {
      const options = asArray(field.options);
      return `<label class="blk-field">${label}<select data-field="${esc(block.id)}:${esc(field.key)}" ${readOnly ? 'disabled' : ''}>
        ${options.map((option) => {
          const valueOf = typeof option === 'object' ? option.value : option;
          const text = typeof option === 'object' ? option.label : option;
          return `<option value="${esc(valueOf)}" ${String(valueOf) === String(value) ? 'selected' : ''}>${esc(text)}</option>`;
        }).join('')}
      </select></label>`;
    }
    if (field.type === 'color') {
      return `<label class="blk-field blk-color">${label}<input type="color" value="${esc(/^#[0-9a-f]{6}$/i.test(String(value)) ? value : '#5b80a6')}" data-field="${esc(block.id)}:${esc(field.key)}" ${readOnly ? 'disabled' : ''} /></label>`;
    }
    const type = field.type === 'number' ? 'number' : 'text';
    return `<label class="blk-field">${label}<input type="${type}" value="${esc(value)}" data-field="${esc(block.id)}:${esc(field.key)}"
      placeholder="${esc(field.placeholder || '')}" ${readOnly ? 'disabled' : ''} /></label>`;
  }

  function paintSurface(surface) {
    const svg = surface?.querySelector?.('.blk-shape');
    if (!svg || !surface.offsetParent) return;
    const w = Math.max(1, Math.round(surface.offsetWidth));
    const h = Math.max(1, Math.round(surface.offsetHeight));
    const d = pathFor(surface.dataset.shape, w, h);
    svg.innerHTML = `<path class="blk-shadow" d="${d}" transform="translate(0 4)"></path><path class="blk-main" d="${d}"></path>`;
  }

  function paintPaths() {
    if (!host.offsetParent) return;
    host.querySelectorAll('.blk-surface[data-shape]').forEach(paintSurface);
  }

  function render() {
    stacksHost.innerHTML = stacks.map((stack, index) => `<div class="blk-root-stack" data-list="root:${index}">
      ${stack.map((block) => renderBlock(block, null, null)).join('')}
    </div>`).join('');
    stacksHost.style.zoom = String(zoom);
    surfaceResize.disconnect();
    host.querySelectorAll('.blk-surface[data-shape]').forEach((surface) => surfaceResize.observe(surface));
    controlsEl.classList.toggle('at-top', canvas.scrollTop < 30);
    const count = stacks.reduce((sum, stack) => sum + stack.length, 0);
    const report = warnings.length ? ` · ${warnings.length} note${warnings.length === 1 ? '' : 's'}` : '';
    status(`${count} block${count === 1 ? '' : 's'} in ${stacks.length} stack${stacks.length === 1 ? '' : 's'}${report}`);
    if (warnings.length) statusEl.title = warnings.join('\n');
    else statusEl.removeAttribute('title');
    requestAnimationFrame(paintPaths);
  }

  /* ---------------------------------------------------------------------- */
  /* Mutation + apply                                                       */
  /* ---------------------------------------------------------------------- */

  function applyNow() {
    if (readOnly) return;
    clearTimeout(applyTimer);
    applyTimer = 0;
    applying = true;
    try {
      onApply({ stacks, removed: [...removed] });
    } finally {
      applying = false;
    }
  }

  function applySoon(delay = 220) {
    if (readOnly) return;
    clearTimeout(applyTimer);
    applyTimer = setTimeout(applyNow, delay);
  }

  function changed({ structural = true } = {}) {
    if (!structural) { applySoon(); return; }
    onBeforeEdit();
    removed = new Set([...removed].filter((id) => {
      let used = false;
      eachBlock(stacks, (block) => { if (block.id === id) used = true; });
      return used;
    }));
    applyNow();
    render();
  }

  function markRemoved(block) {
    for (const id of nodeIdsIn(block)) removed.add(id);
  }

  function removeBlock(id) {
    const spot = locate(id);
    if (!spot) return null;
    if (spot.socketPin) {
      delete spot.owner.inputs[spot.socketPin];
    } else {
      spot.list.splice(spot.index, 1);
    }
    markRemoved(spot.block);
    if (selectedId === id) selectedId = null;
    return spot.block;
  }

  function insertBlock(list, index, block) {
    list.splice(Math.max(0, Math.min(index, list.length)), 0, block);
  }

  function attachSocket(owner, pin, block) {
    owner.inputs[pin] = { kind: 'block', block };
    block.shape = 'reporter';
  }

  function addFromDefinition(type, { list = null, index = 0, socket = null } = {}) {
    const definition = def(type);
    if (!definition) return null;
    const block = createBlock(definition, profile, newId());
    if (isReporter(definition) && !socket) {
      status('Value blocks go inside a value socket.');
      return null;
    }
    onBeforeEdit();
    if (socket) attachSocket(socket.owner, socket.pin, block);
    else if (list) insertBlock(list, index, block);
    else {
      const hatStack = blockShape(definition, profile) === 'hat'
        ? null
        : stacks.find((stack) => stack.length && blockShape(def(stack[0].type), profile) === 'hat');
      if (hatStack) {
        const hat = hatStack[0];
        hat.slots = hat.slots || {};
        hat.slots.next = hat.slots.next || [];
        hat.slots.next.push(block);
      } else {
        if (!stacks.length) stacks.push([]);
        stacks[stacks.length - 1].push(block);
      }
    }
    selectedId = block.id;
    changed({ structural: false });
    render();
    return block;
  }

  function duplicateBlock(id) {
    const spot = locate(id);
    if (!spot || readOnly) return;
    const copy = cloneBlockDeep(spot.block, () => newId());
    if (spot.socketPin) {
      status('A socket holds one value block.');
      return;
    }
    insertBlock(spot.list, spot.index + 1, copy);
    selectedId = copy.id;
    changed({ structural: false });
  }

  /* ---------------------------------------------------------------------- */
  /* Drag and drop                                                          */
  /* ---------------------------------------------------------------------- */

  function listFromElement(element) {
    const holder = element?.closest?.('[data-list]');
    if (!holder) return null;
    const key = holder.dataset.list;
    if (key.startsWith('root:')) {
      const index = Number(key.slice(5));
      return stacks[index] ? { list: stacks[index], slot: null } : null;
    }
    if (key.startsWith('slot:')) {
      const [, blockId, slotId] = key.split(':');
      const spot = locate(blockId);
      const owner = spot?.block || null;
      if (!owner) return null;
      owner.slots = owner.slots || {};
      owner.slots[slotId] = owner.slots[slotId] || [];
      return { list: owner.slots[slotId], slot: { block: owner, slotId } };
    }
    return null;
  }

  function dropIndex(list, clientY, draggedId) {
    const nodes = [...canvas.querySelectorAll('[data-list]')]
      .filter((holder) => holder.dataset.list === listKey(list))
      .flatMap((holder) => [...holder.children].filter((child) => child.classList?.contains('blk-block')));
    let index = 0;
    for (const node of nodes) {
      if (node.dataset.block === draggedId) continue;
      const rect = node.getBoundingClientRect();
      if (clientY > rect.top + rect.height / 2) index += 1;
    }
    return index;
  }

  function listKey(list) {
    for (let index = 0; index < stacks.length; index += 1) if (stacks[index] === list) return `root:${index}`;
    let key = null;
    eachBlock(stacks, (block) => {
      for (const [slotId, children] of Object.entries(block.slots || {})) if (children === list) key = `slot:${block.id}:${slotId}`;
    });
    return key;
  }

  function startDrag(event, block, mode) {
    if (readOnly || event.button > 0) return;
    drag = { block, mode, startX: event.clientX, startY: event.clientY, active: false, ghost: null, source: block ? locate(block.id) : null };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp, { once: true });
    window.addEventListener('pointercancel', cancelDrag, { once: true });
  }

  function onPointerMove(event) {
    if (!drag) return;
    if (!drag.active) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 5) return;
      drag.active = true;
      if (drag.mode === 'new') drag.block = createBlock(def(drag.type), profile, newId());
      if (!drag.block) return;
      const theme = themeFor(def(drag.block.type));
      drag.ghost = document.createElement('div');
      drag.ghost.className = 'blk-ghost';
      drag.ghost.innerHTML = `<span class="blk-ghost-chip" style="--blk:${theme.primary};--blk-dark:${theme.dark}">${esc(def(drag.block.type)?.title || drag.block.type)}</span>`;
      document.body.append(drag.ghost);
      document.body.classList.add('blk-dragging');
      const original = canvas.querySelector(`[data-block="${CSS.escape(drag.block.id)}"]`);
      if (original) original.classList.add('blk-dragging-block');
    }
    drag.ghost.style.transform = `translate(${event.clientX + 14}px, ${event.clientY + 12}px)`;
    highlightDropTarget(event.clientX, event.clientY);
  }

  function targetAt(x, y) {
    const element = document.elementFromPoint(x, y);
    if (!element) return null;
    if (element.closest('[data-trash]')) return { kind: 'trash' };
    const socket = element.closest('[data-socket]');
    if (socket) {
      const [blockId, pin] = socket.dataset.socket.split(':');
      const spot = locate(blockId);
      if (spot?.block) return { kind: 'socket', owner: spot.block, pin, element: socket };
    }
    const listHolder = element.closest('[data-list]');
    if (listHolder) {
      const found = listFromElement(listHolder);
      if (found) return { kind: 'list', ...found, element: listHolder };
    }
    if (element.closest('.blk-canvas')) return { kind: 'root' };
    return null;
  }

  function highlightDropTarget(x, y) {
    canvas.querySelectorAll('.blk-drop').forEach((node) => node.classList.remove('blk-drop'));
    const target = targetAt(x, y);
    if (!target) return;
    if (target.kind === 'trash') { trashEl.classList.add('hot'); return; }
    trashEl.classList.remove('hot');
    if (target.kind === 'socket') target.element.classList.add('blk-drop');
    else if (target.kind === 'list') target.element.classList.add('blk-drop');
    else if (target.kind === 'root') canvas.classList.add('blk-drop');
  }

  function finishDrag(x, y) {
    const target = targetAt(x, y);
    const block = drag?.block;
    const mode = drag?.mode;
    cancelGhost();
    if (!target || !block) return false;
    if (target.kind === 'trash') {
      if (mode === 'move') { removeBlock(block.id); changed({ structural: true }); render(); }
      return true;
    }
    if (target.kind === 'socket') {
      if (!isReporter(def(block.type)) && block.shape !== 'reporter') {
        status('Only value blocks fit in a socket.');
        return false;
      }
      onBeforeEdit();
      if (mode === 'move') removeBlock(block.id);
      attachSocket(target.owner, target.pin, block);
      selectedId = block.id;
      changed({ structural: false });
      render();
      return true;
    }
    if (target.kind === 'list') {
      if (isReporter(def(block.type))) { status('Value blocks must go into a socket.'); return false; }
      onBeforeEdit();
      if (mode === 'move') removeBlock(block.id);
      const index = dropIndex(target.list, y, block.id);
      insertBlock(target.list, index, block);
      selectedId = block.id;
      changed({ structural: false });
      render();
      return true;
    }
    if (target.kind === 'root') {
      if (isReporter(def(block.type))) { status('Value blocks must go into a socket.'); return false; }
      onBeforeEdit();
      if (mode === 'move') removeBlock(block.id);
      stacks.push([block]);
      selectedId = block.id;
      changed({ structural: false });
      render();
      return true;
    }
    return false;
  }

  function onPointerUp(event) {
    window.removeEventListener('pointermove', onPointerMove);
    if (!drag) return;
    const wasActive = drag.active;
    if (wasActive) {
      const moved = finishDrag(event.clientX, event.clientY);
      suppressClick = Date.now() + 300;
      if (!moved && drag.mode === 'move') render();
    }
    const id = drag.block?.id;
    drag = null;
    document.body.classList.remove('blk-dragging');
    trashEl.classList.remove('hot');
    canvas.querySelectorAll('.blk-dragging-block').forEach((node) => node.classList.remove('blk-dragging-block'));
    canvas.querySelectorAll('.blk-drop').forEach((node) => node.classList.remove('blk-drop'));
    if (!wasActive && id) { selectedId = id; render(); }
  }

  function cancelGhost() {
    drag?.ghost?.remove();
    if (drag) drag.ghost = null;
    trashEl.classList.remove('hot');
    canvas.querySelectorAll('.blk-dragging-block').forEach((node) => node.classList.remove('blk-dragging-block'));
    canvas.querySelectorAll('.blk-drop').forEach((node) => node.classList.remove('blk-drop'));
    document.body.classList.remove('blk-dragging');
  }

  function cancelDrag() {
    window.removeEventListener('pointermove', onPointerMove);
    cancelGhost();
    drag = null;
  }

  /* ---------------------------------------------------------------------- */
  /* Events                                                                 */
  /* ---------------------------------------------------------------------- */

  let suppressClick = 0;

  function setZoom(next) {
    zoom = Math.max(0.4, Math.min(1.8, Math.round(next * 10) / 10));
    stacksHost.style.zoom = String(zoom);
    requestAnimationFrame(paintPaths);
  }

  host.addEventListener('pointerdown', (event) => {
    const tool = event.target.closest('[data-tool]');
    if (tool) {
      event.preventDefault();
      startDrag(event, null, 'new');
      drag.type = tool.dataset.tool;
      return;
    }
    if (event.target.closest('input, select, textarea, button, .blk-socket')) return;
    const blockEl = event.target.closest('[data-block]');
    if (blockEl) {
      const block = locate(blockEl.dataset.block)?.block;
      if (!block) return;
      event.preventDefault();
      startDrag(event, block, 'move');
      return;
    }
    if (event.target.closest('.blk-canvas')) startPan(event);
  });

  function startPan(event) {
    if (event.button > 0) return;
    pan = { x: event.clientX, y: event.clientY, left: canvas.scrollLeft, top: canvas.scrollTop, moved: false };
    canvas.classList.add('panning');
    window.addEventListener('pointermove', onPanMove);
    window.addEventListener('pointerup', endPan, { once: true });
  }

  function onPanMove(event) {
    if (!pan) return;
    const dx = event.clientX - pan.x;
    const dy = event.clientY - pan.y;
    if (!pan.moved && Math.hypot(dx, dy) < 4) return;
    pan.moved = true;
    canvas.scrollLeft = pan.left - dx;
    canvas.scrollTop = pan.top - dy;
  }

  function endPan() {
    if (!pan) return;
    const moved = pan.moved;
    pan = null;
    canvas.classList.remove('panning');
    window.removeEventListener('pointermove', onPanMove);
    if (moved) suppressClick = Date.now() + 200;
  }

  host.addEventListener('click', (event) => {
    if (Date.now() < suppressClick) { event.preventDefault(); return; }
    const category = event.target.closest('[data-blk="cat-toggle"]');
    if (category) {
      activeCategory = activeCategory === category.dataset.cat ? null : category.dataset.cat;
      renderToolbox();
      return;
    }
    if (event.target.closest('[data-blk="zoom-in"]')) { setZoom(zoom + 0.1); return; }
    if (event.target.closest('[data-blk="zoom-out"]')) { setZoom(zoom - 0.1); return; }
    if (event.target.closest('[data-blk="zoom-reset"]')) {
      setZoom(1);
      canvas.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
      return;
    }
    const tool = event.target.closest('[data-tool]');
    if (tool) {
      const spot = selectedId ? locate(selectedId) : null;
      if (def(tool.dataset.tool) && isReporter(def(tool.dataset.tool))) {
        status('Drag a value block into a socket to use it.');
      } else if (spot?.list) {
        addFromDefinition(tool.dataset.tool, { list: spot.list, index: spot.index + 1 });
      } else {
        addFromDefinition(tool.dataset.tool);
      }
      return;
    }
    const blockEl = event.target.closest('[data-block]');
    if (blockEl) {
      selectedId = blockEl.dataset.block;
      render();
      return;
    }
    if (event.target.closest('.blk-canvas')) {
      selectedId = null;
      if (activeCategory) { activeCategory = null; renderToolbox(); }
      render();
    }
  });

  host.addEventListener('input', (event) => {
    const input = event.target.closest('[data-field]');
    if (!input) return;
    const [blockId, key] = input.dataset.field.split(':');
    const block = locate(blockId)?.block;
    const field = asArray(def(block?.type)?.fields).find((item) => item.key === key);
    if (!block || !field) return;
    let value = input.type === 'checkbox' ? input.checked : input.value;
    if (field.type === 'number') value = Number(value);
    block.fields[key] = value;
    changed({ structural: false });
  });

  host.addEventListener('change', (event) => {
    if (event.target.closest('[data-field]')) applySoon(0);
  });

  host.addEventListener('keydown', (event) => {
    if (event.target.matches('input, select, textarea, button')) return;
    if (event.key === 'Escape' && activeCategory) {
      activeCategory = null;
      renderToolbox();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (event.shiftKey) options.onRedo?.(); else options.onUndo?.();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y') {
      event.preventDefault();
      options.onRedo?.();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'd' && selectedId) {
      event.preventDefault();
      duplicateBlock(selectedId);
      return;
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && selectedId) {
      event.preventDefault();
      if (removeBlock(selectedId)) changed({ structural: true });
    }
  });

  canvas.addEventListener('scroll', () => controlsEl.classList.toggle('at-top', canvas.scrollTop < 30), { passive: true });

  const resize = new ResizeObserver(() => requestAnimationFrame(paintPaths));
  resize.observe(canvas);
  resize.observe(stacksHost);
  const surfaceResize = new ResizeObserver((entries) => {
    for (const entry of entries) paintSurface(entry.target);
  });
  if (document.fonts?.ready) document.fonts.ready.then(() => paintPaths());

  function destroy() {
    clearTimeout(applyTimer);
    cancelDrag();
    resize.disconnect();
    surfaceResize.disconnect();
    host.innerHTML = '';
    host.classList.remove('blk-host');
  }

  function load(script, { force = false } = {}) {
    const nextSignature = `${script?.id || ''}:${JSON.stringify(script?.graph || {}).length}:${script?.graph?.nodes?.length || 0}:${script?.graph?.edges?.length || 0}`;
    if (!force && nextSignature === signature && stacks.length) return;
    signature = nextSignature;
    const program = blocksFromGraph(script, { getDef: def, profile });
    stacks = program.stacks;
    warnings = program.warnings;
    removed = new Set();
    selectedId = null;
    renderToolbox();
    render();
  }

  function program() {
    return { stacks, removed: [...removed] };
  }

  function commit() {
    if (applyTimer) applyNow();
  }

  return {
    load, program, commit, destroy, render,
    get stacks() { return stacks; },
    get warnings() { return warnings; },
    get busy() { return applying; },
  };
}
