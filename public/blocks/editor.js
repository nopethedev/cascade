/* Cascade block editor — a hand-built Blockly-style workspace.
 *
 * Deliberately not Blockly: the workspace renders the project's own block
 * registry, keeps the graph as the source of truth and shares its converter
 * (./model.mjs) with the server tests. Blocks are DOM elements; dragging uses
 * pointer events with a floating ghost and drop targets, so it also works with
 * touch and pen input.
 */
import {
  blocksFromGraph, graphFromBlocks, paletteGroups, controlLayout, dataPins,
  createBlock, cloneBlockDeep, walkBlocks, isReporter, defCategory, blockShape,
} from './model.mjs';

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const asArray = (value) => (Array.isArray(value) ? value : []);
const SYNTHETIC = /^(ref_|jump_|unknown_|deep_|blk_)/;

export function createBlockEditor(options) {
  const {
    host, profile = 'flow', getDefs, getDef, getScript, newId,
    onApply = () => {}, onBeforeEdit = () => {}, onStatus = () => {}, readOnly = false,
  } = options;

  let stacks = [];
  let warnings = [];
  let removed = new Set();
  let selectedId = null;
  let search = '';
  let collapsed = new Set();
  let signature = '';
  let applying = false;
  let applyTimer = 0;
  let drag = null;
  let lastPointer = null;

  host.classList.add('blk-host');
  host.innerHTML = `
    <div class="blk-shell">
      <aside class="blk-toolbox" aria-label="Block toolbox">
        <div class="blk-toolbox-head">
          <b>Blocks</b>
          <button type="button" class="blk-mini" data-blk="collapse" title="Collapse toolbox">⟨</button>
        </div>
        <label class="blk-search"><span class="blk-search-icon">⌕</span>
          <input type="search" data-blk="search" placeholder="Search ${profile === 'game' ? 'game' : 'Discord'} blocks…" aria-label="Search blocks" />
        </label>
        <div class="blk-cats" data-blk="cats"></div>
      </aside>
      <div class="blk-workspace">
        <div class="blk-toolbar">
          <span class="blk-toolbar-title">${profile === 'game' ? 'Game blocks' : 'Discord blocks'}</span>
          <span class="blk-toolbar-hint">Drag blocks into the stack. Values snap into sockets.</span>
          <span class="blk-toolbar-spacer"></span>
          <button type="button" class="blk-mini" data-blk="undo" title="Undo (Ctrl+Z)">↶</button>
          <button type="button" class="blk-mini" data-blk="redo" title="Redo (Ctrl+Shift+Z)">↷</button>
          <button type="button" class="blk-mini" data-blk="fit" title="Scroll to top">⤒</button>
        </div>
        <div class="blk-canvas" data-blk="canvas" tabindex="0">
          <div class="blk-empty" data-blk="empty" hidden><b>No blocks yet.</b><span>Drag an event or action from the toolbox to start.</span></div>
          <div class="blk-stacks" data-blk="stacks"></div>
          <div class="blk-trash" data-blk="trash" hidden>Drop here to delete</div>
        </div>
        <div class="blk-status" data-blk="status">Ready</div>
      </div>
    </div>`;

  const $ = (name) => host.querySelector(`[data-blk="${name}"]`);
  const canvas = $('canvas');
  const stacksHost = $('stacks');
  const catsHost = $('cats');
  const statusEl = $('status');
  const emptyEl = $('empty');
  const trashEl = $('trash');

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
    const groups = paletteGroups(defs(), profile, search);
    catsHost.innerHTML = groups.map((group) => {
      const open = !collapsed.has(group.category) || Boolean(search);
      return `<section class="blk-cat ${open ? 'open' : ''}" data-cat="${esc(group.category)}">
        <button type="button" class="blk-cat-head" data-blk="cat-toggle" data-cat="${esc(group.category)}">
          <span class="blk-caret">${open ? '▾' : '▸'}</span>${esc(group.category)}
          <small>${group.items.length}</small>
        </button>
        <div class="blk-cat-items" ${open ? '' : 'hidden'}>
          ${group.items.map((item) => `<button type="button" class="blk-tool" data-tool="${esc(item.type)}" title="${esc(item.description || item.title)}">
            <i style="--blk-color:${esc(item.color || '#64748b')}"></i>
            <span>${esc(item.title)}</span>
            <em>${isReporter(item) ? 'value' : defSpecial(item)}</em>
          </button>`).join('')}
        </div>
      </section>`;
    }).join('') || '<div class="blk-tool-empty">No blocks match that search.</div>';
  }

  function defSpecial(item) {
    if (item.trigger) return 'event';
    if (item.special === 'entry') return 'event';
    if (controlLayout(item, profile)) return 'control';
    return 'action';
  }

  function renderBlock(block, owner, slotId) {
    if (!block) return '';
    if (block.shape === 'jump') return `<div class="blk-block blk-jump" data-block="${esc(block.id)}"><span>↪</span> continues at ${esc(def(block.type)?.title || block.type)}</div>`;
    const definition = def(block.type);
    if (!definition) return `<div class="blk-block blk-unknown" data-block="${esc(block.id)}">Unknown block: ${esc(block.type)}</div>`;
    const color = definition.color || '#64748b';
    const isHat = block.shape === 'hat';
    const isReporterBlock = block.shape === 'reporter';
    const layout = controlLayout(definition, profile);
    const title = block.ref ? `${definition.title} · ${block.outPin || ''}` : definition.title;
    const selected = block.id === selectedId;
    const classes = ['blk-block', isReporterBlock ? 'blk-reporter' : 'blk-statement', isHat ? 'blk-hat' : '', selected ? 'sel' : ''].filter(Boolean).join(' ');

    const fields = asArray(definition.fields).filter((field) => !field.hidden);
    const fieldHtml = fields.map((field) => renderField(block, field)).join('');
    const inputPins = dataPins(definition, 'inputs').filter((pin) => !fields.some((field) => field.key === pin.id));
    const sockets = inputPins.map((pin) => {
      const socket = block.inputs?.[pin.id];
      const label = pin.label || pin.id;
      const inside = socket?.block ? renderBlock(socket.block, block, pin.id) : '';
      return `<span class="blk-socket-wrap"><span class="blk-socket-label">${esc(label)}</span>
        <span class="blk-socket ${socket?.block ? 'filled' : ''}" data-socket="${esc(block.id)}:${esc(pin.id)}" title="${esc(pin.type || 'any')}">
          ${inside || '<span class="blk-socket-empty">◌ value</span>'}
        </span></span>`;
    }).join('');

    const slots = layout ? layout.slots.map((slot) => `
      <div class="blk-clabel">${esc(slot.label)}</div>
      <div class="blk-cslot" data-slot="${esc(block.id)}:${esc(slot.id)}">
        <div class="blk-stack" data-list="slot:${esc(block.id)}:${esc(slot.id)}">
          ${asArray(block.slots?.[slot.id]).map((child) => renderBlock(child, block, slot.id)).join('')}
        </div>
        <div class="blk-slot-empty">drop blocks</div>
      </div>`).join('') + `<div class="blk-clabel blk-after-label">${esc(layout.shape === 'loop' ? 'after loop' : 'after')}</div>` : '';

    return `<div class="${classes}" data-block="${esc(block.id)}" style="--blk-color:${esc(color)}">
      <div class="blk-head">
        <span class="blk-grip" aria-hidden="true">⠿</span>
        <span class="blk-title">${esc(title)}</span>
        ${block.outPin ? `<span class="blk-outpin">${esc(block.outPin)}</span>` : ''}
        ${readOnly ? '' : `<button type="button" class="blk-del" data-del="${esc(block.id)}" title="Delete block" aria-label="Delete ${esc(title)}">×</button>`}
      </div>
      ${fieldHtml || sockets ? `<div class="blk-body">${fieldHtml}${sockets}</div>` : ''}
      ${slots}
    </div>`;
  }

  function renderField(block, field) {
    const value = block.fields?.[field.key] ?? field.default ?? '';
    const label = `<span class="blk-field-label">${esc(field.label || field.key)}</span>`;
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
      return `<label class="blk-field blk-color">${label}<input type="color" value="${esc(/^#[0-9a-f]{6}$/i.test(String(value)) ? value : '#64748b')}" data-field="${esc(block.id)}:${esc(field.key)}" ${readOnly ? 'disabled' : ''} /></label>`;
    }
    const type = field.type === 'number' ? 'number' : 'text';
    const rows = Number(field.rows) || 0;
    return `<label class="blk-field ${rows > 1 ? 'blk-wide' : ''}">${label}<input type="${type}" value="${esc(value)}" data-field="${esc(block.id)}:${esc(field.key)}"
      placeholder="${esc(field.placeholder || '')}" ${readOnly ? 'disabled' : ''} /></label>`;
  }

  function render() {
    stacksHost.innerHTML = stacks.map((stack, index) => `<div class="blk-root-stack" data-list="root:${index}">
      ${stack.map((block) => renderBlock(block, null, null)).join('')}
    </div>`).join('');
    emptyEl.hidden = stacks.length > 0;
    const count = stacks.reduce((sum, stack) => sum + stack.length, 0);
    const report = warnings.length ? ` · ${warnings.length} note${warnings.length === 1 ? '' : 's'}` : '';
    status(`${count} block${count === 1 ? '' : 's'} in ${stacks.length} stack${stacks.length === 1 ? '' : 's'}${report}`);
    if (warnings.length) statusEl.title = warnings.join('\n');
    else statusEl.removeAttribute('title');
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
      status('Value blocks go inside a value socket — drag it next to a field.');
      return null;
    }
    onBeforeEdit();
    if (socket) attachSocket(socket.owner, socket.pin, block);
    else if (list) insertBlock(list, index, block);
    else {
      const root = blockShape(definition, profile) === 'hat'
        ? null
        : stacks.find((stack) => stack.length && blockShape(def(stack[0].type), profile) === 'hat');
      if (root) root.push(block);
      else {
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
      status('A socket holds one value block — drag another onto it to replace this one.');
      return;
    } else {
      insertBlock(spot.list, spot.index + 1, copy);
    }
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
    lastPointer = { x: event.clientX, y: event.clientY };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp, { once: true });
    window.addEventListener('pointercancel', cancelDrag, { once: true });
  }

  function onPointerMove(event) {
    if (!drag) return;
    lastPointer = { x: event.clientX, y: event.clientY };
    if (!drag.active) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 5) return;
      drag.active = true;
      if (drag.mode === 'new') drag.block = createBlock(def(drag.type), profile, newId());
      if (!drag.block) return;
      drag.ghost = document.createElement('div');
      drag.ghost.className = 'blk-ghost';
      drag.ghost.innerHTML = `<span class="blk-ghost-chip" style="--blk-color:${esc(def(drag.block.type)?.color || '#64748b')}">${esc(def(drag.block.type)?.title || drag.block.type)}</span>`;
      document.body.append(drag.ghost);
      trashEl.hidden = false;
      document.body.classList.add('blk-dragging');
      const original = canvas.querySelector(`[data-block="${CSS.escape(drag.block.id)}"]`);
      if (original) original.classList.add('dragging');
    }
    drag.ghost.style.transform = `translate(${event.clientX + 12}px, ${event.clientY + 10}px) rotate(-1.5deg)`;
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
    if (!target || target.kind === 'trash') { if (target?.kind === 'trash') trashEl.classList.add('hot'); return; }
    trashEl.classList.remove('hot');
    if (target.kind === 'socket') target.element.classList.add('blk-drop');
    else if (target.kind === 'list') target.element.classList.add('blk-drop');
    else if (target.kind === 'root') canvas.classList.add('blk-drop');
  }

  function finishDrag(x, y) {
    const target = targetAt(x, y);
    const block = drag?.block;
    const mode = drag?.mode;
    const source = drag?.source;
    cancelGhost();
    if (!target || !block) return false;
    if (target.kind === 'trash') {
      if (mode === 'move') { removeBlock(block.id); changed({ structural: true }); }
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
      return true;
    }
    if (target.kind === 'root') {
      if (isReporter(def(block.type))) { status('Value blocks must go into a socket.'); return false; }
      onBeforeEdit();
      if (mode === 'move') removeBlock(block.id);
      stacks.push([block]);
      selectedId = block.id;
      changed({ structural: false });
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
    trashEl.hidden = true;
    canvas.querySelectorAll('.dragging').forEach((node) => node.classList.remove('dragging'));
    canvas.querySelectorAll('.blk-drop').forEach((node) => node.classList.remove('blk-drop'));
    if (!wasActive && id) { selectedId = id; render(); }
  }

  function cancelGhost() {
    drag?.ghost?.remove();
    if (drag) drag.ghost = null;
    trashEl.hidden = true;
    trashEl.classList.remove('hot');
    canvas.querySelectorAll('.dragging').forEach((node) => node.classList.remove('dragging'));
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
  host.addEventListener('pointerdown', (event) => {
    const del = event.target.closest('[data-del]');
    if (del) {
      event.stopPropagation();
      if (readOnly) return;
      removeBlock(del.dataset.del);
      changed({ structural: true });
      return;
    }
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
  });

  host.addEventListener('click', (event) => {
    if (Date.now() < suppressClick) { event.preventDefault(); return; }
    const toggle = event.target.closest('[data-blk="cat-toggle"]');
    if (toggle) {
      const category = toggle.dataset.cat;
      if (collapsed.has(category)) collapsed.delete(category); else collapsed.add(category);
      renderToolbox();
      return;
    }
    if (event.target.closest('[data-blk="collapse"]')) {
      host.classList.toggle('toolbox-collapsed');
      return;
    }
    if (event.target.closest('[data-blk="fit"]')) {
      canvas.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    if (event.target.closest('[data-blk="undo"]')) { options.onUndo?.(); return; }
    if (event.target.closest('[data-blk="redo"]')) { options.onRedo?.(); return; }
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
    if (event.target.closest('.blk-canvas')) { selectedId = null; render(); }
  });

  host.addEventListener('input', (event) => {
    const input = event.target.closest('[data-field]');
    if (input) {
      const [blockId, key] = input.dataset.field.split(':');
      const block = locate(blockId)?.block;
      const field = asArray(def(block?.type)?.fields).find((item) => item.key === key);
      if (!block || !field) return;
      let value = input.type === 'checkbox' ? input.checked : input.value;
      if (field.type === 'number') value = Number(value);
      block.fields[key] = value;
      changed({ structural: false });
      return;
    }
    if (event.target.closest('[data-blk="search"]')) return;
  });

  host.addEventListener('change', (event) => {
    if (event.target.closest('[data-field]')) applySoon(0);
  });

  host.addEventListener('keydown', (event) => {
    if (event.target.matches('input, select, textarea, button')) return;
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

  host.addEventListener('input', (event) => {
    const searchInput = event.target.closest('[data-blk="search"]');
    if (!searchInput) return;
    search = searchInput.value;
    renderToolbox();
  });

  function destroy() {
    clearTimeout(applyTimer);
    cancelDrag();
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
