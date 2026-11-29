/* Cascade block workspace — powered by Blockly.
 *
 * The node graph stays the source of truth. Blockly is the editor: every
 * registry definition becomes a Blockly block, every saved graph is loaded
 * into a workspace, and every workspace edit is converted back through
 * ./model.mjs. Flow and Game Studio therefore share one real Blockly canvas
 * instead of a look-alike.
 */

import {
  blocksFromGraph, paletteGroups, controlLayout, dataPins,
  isHat, isReporter, blockShape, walkBlocks,
} from './model.mjs';

const asArray = (value) => (Array.isArray(value) ? value : []);
const HEX = /^#[0-9a-f]{6}$/i;
const FALLBACK_COLOUR = '#5b80a6';
const FIELD = 'F_';
const VALUE = 'V_';
const SLOT = 'S_';
const REF_TYPE = 'cascade_ref';
const JUMP_TYPE = 'cascade_jump';
const LITERAL_TYPE = 'cascade_literal';
const BOOLEAN_TYPE = 'cascade_boolean';
const UNKNOWN_TYPE = 'cascade_unknown';
const MAX_ROW_ARGS = 8;

const encodeType = (type) => `cascade_${String(type).replace(/[^A-Za-z0-9]/g, (ch) => `_${ch.charCodeAt(0).toString(16)}`)}`;

const colourOf = (item) => (HEX.test(String(item?.color || '')) ? String(item.color) : FALLBACK_COLOUR);
const textValue = (raw) => (raw === null || raw === undefined ? '' : typeof raw === 'object' ? JSON.stringify(raw) : String(raw));

function fieldValue(field, raw) {
  if (field.type === 'number') return Number.isFinite(Number(raw)) ? Number(raw) : 0;
  if (field.type === 'checkbox') return raw === true || raw === 'true' || raw === 'TRUE';
  if (field.type === 'color' || field.type === 'colour') return HEX.test(String(raw)) ? String(raw) : FALLBACK_COLOUR;
  return textValue(raw);
}

function fieldArg(field) {
  const name = FIELD + field.key;
  if (field.type === 'number') {
    const arg = { type: 'field_number', name, value: fieldValue(field, field.default) };
    if (Number.isFinite(Number(field.min))) arg.min = Number(field.min);
    if (Number.isFinite(Number(field.max))) arg.max = Number(field.max);
    return arg;
  }
  if (field.type === 'checkbox') return { type: 'field_checkbox', name, checked: fieldValue(field, field.default) };
  if (field.type === 'color' || field.type === 'colour') return { type: 'field_colour', name, colour: fieldValue(field, field.default) };
  if (field.type === 'select') {
    const options = [];
    const seen = new Set();
    for (const option of asArray(field.options)) {
      const value = option && typeof option === 'object' ? option.value : option;
      const label = option && typeof option === 'object' ? (option.label ?? option.value) : option;
      const key = String(value);
      if (seen.has(key)) continue;
      seen.add(key);
      options.push([String(label), key]);
    }
    if (options.length) return { type: 'field_dropdown', name, options };
  }
  return { type: 'field_input', name, text: textValue(field.default), spellcheck: false };
}

/**
 * Builds the Blockly JSON definition for one registry node. Pins are value
 * sockets with an inline shadow value, so a value can be typed in place or
 * replaced by a reporter block. Pure (no Blockly), which keeps it testable.
 */
export function blockDefinition(item, profile = 'flow') {
  const title = String(item.title || item.type);
  const rows = [{ text: [title], args: [] }];
  let row = rows[0];
  const word = (text) => row.text.push(String(text));
  const push = (arg) => {
    if (row.text.length && row.args.length >= MAX_ROW_ARGS) {
      row = { text: [], args: [] };
      rows.push(row);
    }
    row.args.push(arg);
    row.text.push(`%${row.args.length}`);
  };

  const pins = dataPins(item, 'inputs');
  /* A pin and a field can share a key (Branch's condition, Compare's a/b,
     Delay's ms). The pin wins: it renders as a socket with an inline value
     block, so a value can be typed in place or attached from the palette. */
  const pinFields = new Map(pins.map((pin) => [pin.id, pin]));
  const fields = asArray(item.fields).filter((field) => !field.hidden && !pinFields.has(field.key));
  for (const field of fields) {
    if (field.label && field.label !== field.key) { word(' '); word(field.label); word(':'); word(' '); }
    push(fieldArg(field));
  }

  for (const pin of pins) {
    word(' '); word(pin.label || pin.id); word(' ');
    const field = asArray(item.fields).find((entry) => entry.key === pin.id && !entry.hidden);
    const fallback = field?.default !== undefined ? fieldValue(field, field.default) : (pin.default ?? '');
    const shadow = pin.type === 'boolean'
      ? { type: BOOLEAN_TYPE, fields: { BOOL: fallback === true || fallback === 'true' } }
      : { type: LITERAL_TYPE, fields: { VALUE: textValue(fallback) } };
    push({ type: 'input_value', name: VALUE + pin.id, shadow });
  }

  const layout = controlLayout(item, profile);
  const slots = layout ? layout.slots : (isHat(item, profile) ? [{ id: 'next', label: '' }] : []);
  /* Statement inputs start a new message row so Blockly indents the body
     from the block's left arm instead of from the end of the title. */
  for (const slot of slots) {
    row = { text: [], args: [] };
    rows.push(row);
    if (slot.label && slot.label !== 'next') { word(slot.label); word(' '); }
    push({ type: 'input_statement', name: SLOT + slot.id });
  }

  const json = { colour: colourOf(item), tooltip: String(item.description || title), inputsInline: true };
  rows.forEach((entry, index) => {
    json[`message${index}`] = entry.text.join('').replace(/\s+/g, ' ').trim() || ' ';
    if (entry.args.length) json[`args${index}`] = entry.args;
  });
  if (isHat(item, profile)) {
    json.nextStatement = null;
    json.hat = 'cap';
  } else if (isReporter(item)) {
    json.output = null;
  } else {
    json.previousStatement = null;
    json.nextStatement = null;
  }
  return json;
}

export function createBlockEditor(options) {
  const {
    host, profile = 'flow', getDefs, getDef, readOnly = false,
    onApply = () => {}, onBeforeEdit = () => {},
  } = options;
  const Blockly = window.Blockly;

  const defCache = new Map();
  const defByType = new Map();
  const layoutCache = new Map();
  let workspace = null;
  let resizeObserver = null;
  let toolboxSignature = '';
  let loadedScriptId = '';
  let loadedSignature = '';
  let stacks = [];
  let warnings = [];
  let lastIds = new Set();
  let applying = false;
  let pending = false;
  let pendingSnapshot = false;
  let timer = 0;
  let destroyed = false;

  if (!Blockly) {
    host.innerHTML = '<div class="blk-unavailable">Blockly could not be loaded. Reload the editor.</div>';
    return {
      load() {}, commit() {}, destroy() {}, render() {}, program: () => ({ stacks: [], removed: [] }),
      get stacks() { return []; }, get warnings() { return []; }, get busy() { return false; },
    };
  }

  const defs = () => asArray(typeof getDefs === 'function' ? getDefs() : getDefs);

  function def(type) {
    if (defCache.has(type)) return defCache.get(type);
    const found = (typeof getDef === 'function' ? getDef(type) : null)
      || defs().find((item) => item?.type === type)
      || null;
    defCache.set(type, found);
    return found;
  }

  /* ---------------------------------------------------------------------- */
  /* Block definitions generated from the node registry                     */
  /* ---------------------------------------------------------------------- */

  function readTextField(field, raw) {
    /* Some registry fields default to JSON objects; keep them objects so a
       round trip through a text field does not stringify node config. */
    if (typeof field.default === 'object' && field.default !== null && typeof raw === 'string') {
      const text = raw.trim();
      if (text.startsWith('{') || text.startsWith('[')) {
        try {
          return JSON.parse(text);
        } catch {
          return raw;
        }
      }
    }
    return raw;
  }

  const definitionFor = (item) => blockDefinition(item, profile);

  function applyDefaults(block, item) {
    for (const field of asArray(item.fields)) {
      if (field.hidden || field.default === undefined) continue;
      const name = FIELD + field.key;
      if (!block.getField(name)) continue;
      try {
        block.setFieldValue(fieldValue(field, field.default), name);
      } catch {
        /* a field type mismatch is not worth breaking the workspace over */
      }
    }
  }

  const defineBlocks = (json) => {
    const define = Blockly.common?.defineBlocksWithJsonArray || Blockly.defineBlocksWithJsonArray;
    define(json);
  };

  function markExtraState(type) {
    const proto = Blockly.Blocks[type];
    if (!proto) return;
    proto.loadExtraState = function loadExtraState(state) {
      this.__cascade = state && typeof state === 'object' ? state : {};
    };
  }

  function ensureSpecialBlocks() {
    if (Blockly.Blocks[LITERAL_TYPE]) return;
    defineBlocks([
      {
        type: LITERAL_TYPE, message0: '%1',
        args0: [{ type: 'field_input', name: 'VALUE', text: '', spellcheck: false }],
        output: null, colour: '#8d99a6', tooltip: 'Value', inputsInline: true,
      },
      {
        type: BOOLEAN_TYPE, message0: '%1',
        args0: [{ type: 'field_checkbox', name: 'BOOL', checked: true }],
        output: null, colour: '#8d99a6', tooltip: 'True or false', inputsInline: true,
      },
      {
        type: REF_TYPE, message0: '%1',
        args0: [{ type: 'field_label_serializable', name: 'LABEL', text: 'value' }],
        output: null, colour: '#7f8c99', tooltip: 'A value produced by a block in the exec chain.',
      },
      {
        type: JUMP_TYPE, message0: '%1',
        args0: [{ type: 'field_label_serializable', name: 'LABEL', text: 'continue' }],
        previousStatement: null, nextStatement: null, colour: '#a6b0b9',
        tooltip: 'This node is already reached higher up; edit the block there.',
      },
      {
        type: UNKNOWN_TYPE, message0: 'Unknown %1',
        args0: [{ type: 'field_label_serializable', name: 'LABEL', text: '' }],
        output: null, colour: '#c05b5b', tooltip: 'This node type is not registered.',
      },
    ]);
    for (const type of [LITERAL_TYPE, BOOLEAN_TYPE, REF_TYPE, JUMP_TYPE, UNKNOWN_TYPE]) markExtraState(type);
  }

  function registerDefinition(item) {
    const type = encodeType(item.type);
    if (Blockly.Blocks[type]) return type;
    const json = definitionFor(item);
    defineBlocks([{ type, ...json }]);
    const proto = Blockly.Blocks[type];
    const init = proto.init;
    proto.init = function cascadeInit() {
      init.call(this);
      if (json.hat) this.hat = json.hat;
      applyDefaults(this, item);
    };
    markExtraState(type);
    defByType.set(type, item);
    return type;
  }

  function ensureDefinitions() {
    ensureSpecialBlocks();
    for (const item of defs()) {
      if (!item?.type) continue;
      registerDefinition(item);
    }
    const groups = paletteGroups(defs(), profile);
    const signature = groups.map((group) => `${group.category}:${group.items.map((item) => item.type).join(',')}`).join('|');
    if (workspace && signature !== toolboxSignature) {
      toolboxSignature = signature;
      workspace.updateToolbox(toolboxJson(groups));
    } else if (!workspace) {
      toolboxSignature = signature;
    }
    return groups;
  }

  function toolboxJson(groups) {
    return {
      kind: 'categoryToolbox',
      contents: groups.map((group) => ({
        kind: 'category',
        name: String(group.category),
        colour: colourOf(group.items[0]),
        contents: group.items
          .filter((item) => item?.type && Blockly.Blocks[encodeType(item.type)])
          .map((item) => ({ kind: 'block', type: encodeType(item.type) })),
      })).filter((category) => category.contents.length),
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Graph -> Blockly                                                       */
  /* ---------------------------------------------------------------------- */

  function stackState(list) {
    let head = null;
    let previous = null;
    for (const model of asArray(list)) {
      const state = modelState(model);
      if (!state) continue;
      if (previous) previous.next = { block: state };
      else head = state;
      previous = state;
    }
    return head;
  }

  function modelState(model) {
    if (!model) return null;
    const title = def(model.type)?.title || model.type || 'block';
    const meta = {
      nodeId: model.id, type: model.type, ref: model.ref || null,
      outPin: model.outPin || null, shape: model.shape || 'statement',
    };
    if (model.shape === 'jump') {
      return { type: JUMP_TYPE, fields: { LABEL: `↪ ${title}` }, extraState: meta };
    }
    if (model.ref) {
      return { type: REF_TYPE, fields: { LABEL: model.outPin ? `${title} · ${model.outPin}` : title }, extraState: meta };
    }
    const item = def(model.type);
    if (!item) {
      return { type: UNKNOWN_TYPE, fields: { LABEL: String(model.type) }, extraState: meta };
    }
    const state = { type: encodeType(item.type), fields: {}, inputs: {}, extraState: meta };
    for (const field of asArray(item.fields)) {
      if (field.hidden) continue;
      if (!model.fields || model.fields[field.key] === undefined) continue;
      state.fields[FIELD + field.key] = fieldValue(field, model.fields[field.key]);
    }
    for (const [pin, socket] of Object.entries(model.inputs || {})) {
      if (!socket) continue;
      if (socket.kind === 'block' && socket.block) {
        const child = modelState(socket.block);
        if (child) state.inputs[VALUE + pin] = { block: child };
      } else if (socket.kind === 'literal') {
        const pinDef = asArray(def(model.type)?.inputs).find((entry) => entry.id === pin);
        state.inputs[VALUE + pin] = pinDef?.type === 'boolean'
          ? { shadow: { type: BOOLEAN_TYPE, fields: { BOOL: socket.value === true || socket.value === 'true' } } }
          : { shadow: { type: LITERAL_TYPE, fields: { VALUE: textValue(socket.value) } } };
      }
    }
    for (const [slot, children] of Object.entries(model.slots || {})) {
      const child = stackState(children);
      if (child) state.inputs[SLOT + slot] = { block: child };
    }
    return state;
  }

  function rememberLayout() {
    if (!workspace || !loadedScriptId) return;
    for (const block of workspace.getTopBlocks(false)) {
      const meta = block.__cascade;
      if (!meta?.nodeId) continue;
      const point = block.getRelativeToSurfaceXY();
      layoutCache.set(`${loadedScriptId}|${meta.nodeId}`, { x: point.x, y: point.y });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Blockly -> graph                                                       */
  /* ---------------------------------------------------------------------- */

  function literalValue(block, pin) {
    if (block.type === BOOLEAN_TYPE) return block.getFieldValue('BOOL') === true;
    const raw = block.getField('VALUE')?.getValue();
    if (pin?.type === 'number') return Number(raw) || 0;
    if (pin?.type === 'boolean') return raw === 'true' || raw === 'TRUE' || raw === true;
    if (pin?.type === 'json' && typeof raw === 'string' && /^[\s]*[[{]/.test(raw)) {
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    }
    return raw;
  }

  function modelFrom(block) {
    const meta = block.__cascade || {};
    const id = meta.nodeId || block.id;
    const type = meta.type || String(block.type).replace(/^cascade_/, '');
    if (block.type === JUMP_TYPE) {
      return { id, type, shape: 'jump', ref: meta.ref || null, fields: {}, inputs: {}, slots: {}, outPin: null };
    }
    if (block.type === REF_TYPE) {
      return { id, type, shape: 'reporter', ref: meta.ref || null, outPin: meta.outPin || null, fields: {}, inputs: {}, slots: {} };
    }
    if (block.type === UNKNOWN_TYPE) {
      return { id, type, shape: 'reporter', fields: {}, inputs: {}, slots: {}, outPin: null, error: 'unknown' };
    }
    const item = defByType.get(block.type) || def(meta.type);
    if (!item) return null;
    const fields = {};
    for (const field of asArray(item.fields)) {
      if (field.hidden) continue;
      const value = block.getField(FIELD + field.key);
      if (!value) continue;
      const raw = value.getValue();
      if (field.type === 'number') fields[field.key] = Number(raw) || 0;
      else if (field.type === 'checkbox') fields[field.key] = raw === true || raw === 'TRUE' || raw === 'true';
      else fields[field.key] = readTextField(field, raw);
    }
    const pins = new Map(dataPins(item, 'inputs').map((pin) => [pin.id, pin]));
    const inputs = {};
    const slots = {};
    for (const input of block.inputList || []) {
      const name = input.name || '';
      if (name.startsWith(VALUE)) {
        const pin = name.slice(VALUE.length);
        const target = input.connection?.targetBlock();
        if (!target) continue;
        if (target.type === LITERAL_TYPE || target.type === BOOLEAN_TYPE) {
          inputs[pin] = { kind: 'literal', value: literalValue(target, pins.get(pin)) };
        } else {
          const child = modelFrom(target);
          if (child) inputs[pin] = { kind: 'block', block: child };
        }
      } else if (name.startsWith(SLOT)) {
        slots[name.slice(SLOT.length)] = chainFrom(input.connection?.targetBlock());
      }
    }
    return {
      id, type: item.type, shape: blockShape(item, profile), ref: meta.ref || null,
      outPin: meta.outPin || null, fields, inputs, slots,
    };
  }

  function chainFrom(block) {
    const list = [];
    let current = block;
    let guard = 0;
    while (current && guard < 500) {
      const model = modelFrom(current);
      if (model) list.push(model);
      current = current.getNextBlock();
      guard += 1;
    }
    return list;
  }

  function collectStacks() {
    return workspace.getTopBlocks(true).map((top) => chainFrom(top)).filter((list) => list.length);
  }

  function nodeIds(list) {
    const ids = new Set();
    walkBlocks(asArray(list), (block) => {
      if (!block) return;
      const id = block.ref || block.id;
      if (id) ids.add(id);
    });
    return ids;
  }

  /* ---------------------------------------------------------------------- */
  /* Apply                                                                  */
  /* ---------------------------------------------------------------------- */

  function applyNow() {
    clearTimeout(timer);
    timer = 0;
    if (!pending || applying || readOnly || !workspace) {
      pending = false;
      pendingSnapshot = false;
      return;
    }
    pending = false;
    pendingSnapshot = false;
    const next = collectStacks();
    const nextIds = nodeIds(next);
    const removed = [...lastIds].filter((id) => !nextIds.has(id));
    lastIds = nextIds;
    stacks = next;
    applying = true;
    try {
      onApply({ stacks: next, removed });
    } finally {
      applying = false;
    }
  }

  function onWorkspaceChange(event) {
    if (applying || readOnly || destroyed) return;
    if (!event || event.isUiEvent) return;
    const type = event.type;
    if (type !== 'create' && type !== 'delete' && type !== 'move' && type !== 'change') return;
    if (type === 'create' && event.blockId) {
      const block = workspace.getBlockById(event.blockId);
      const item = block && !block.__cascade ? defByType.get(block.type) : null;
      if (block && item) {
        block.__cascade = {
          nodeId: typeof options.newId === 'function' ? options.newId() : block.id,
          type: item.type,
          ref: null,
          outPin: null,
          shape: blockShape(item, profile),
        };
      }
    }
    if (!pendingSnapshot) {
      pendingSnapshot = true;
      onBeforeEdit();
    }
    pending = true;
    clearTimeout(timer);
    timer = setTimeout(applyNow, 180);
  }

  function onKeyDown(event) {
    if (!(event.ctrlKey || event.metaKey)) return;
    const key = String(event.key || '').toLowerCase();
    if (key === 'z') {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) options.onRedo?.();
      else options.onUndo?.();
    } else if (key === 'y') {
      event.preventDefault();
      event.stopPropagation();
      options.onRedo?.();
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Workspace                                                              */
  /* ---------------------------------------------------------------------- */

  function start() {
    host.classList.add('blk-host');
    host.innerHTML = '';
    const groups = ensureDefinitions();
    workspace = Blockly.inject(host, {
      toolbox: toolboxJson(groups),
      renderer: 'geras',
      media: '/public/vendor/blockly/media/',
      trashcan: true,
      sounds: false,
      readOnly,
      grid: { spacing: 24, length: 1, colour: '#dcdcdc', snap: false },
      move: { scrollbars: { horizontal: true, vertical: true }, drag: true, wheel: true },
      zoom: { controls: true, wheel: true, startScale: 0.9, maxScale: 2.5, minScale: 0.3, scaleSpeed: 1.15, pinch: true },
    });
    workspace.addChangeListener(onWorkspaceChange);
    host.addEventListener('keydown', onKeyDown, true);
    for (const name of ['undo', 'redo']) {
      try {
        Blockly.ShortcutRegistry.registry.unregister(name);
      } catch {
        /* the shortcut was already removed */
      }
    }
    resizeObserver = new ResizeObserver(() => {
      if (workspace) Blockly.svgResize(workspace);
    });
    resizeObserver.observe(host);
    if (document.fonts?.ready) document.fonts.ready.then(() => { if (workspace) Blockly.svgResize(workspace); });
  }

  function scriptSignature(script) {
    const graph = script?.graph || {};
    return `${script?.id || ''}:${asArray(graph.nodes).length}:${asArray(graph.edges).length}:${JSON.stringify(graph).length}`;
  }

  function load(script, { force = false } = {}) {
    if (!workspace || destroyed) return;
    const signature = scriptSignature(script);
    if (!force && signature === loadedSignature && stacks.length) return;
    loadedSignature = signature;
    defCache.clear();
    ensureDefinitions();
    rememberLayout();

    const program = blocksFromGraph(script, { getDef: def, profile });
    stacks = program.stacks;
    warnings = program.warnings;
    clearTimeout(timer);
    timer = 0;
    pending = false;
    pendingSnapshot = false;

    const scriptId = script?.id || '';
    applying = true;
    Blockly.Events.disable();
    try {
      const blocks = [];
      let restored = 0;
      for (const stack of program.stacks) {
        const head = stackState(stack);
        if (!head) continue;
        const spot = layoutCache.get(`${scriptId}|${stack[0]?.id || ''}`);
        if (spot) {
          head.x = spot.x;
          head.y = spot.y;
          restored += 1;
        }
        blocks.push(head);
      }
      workspace.clear();
      Blockly.serialization.workspaces.load({ blocks: { blocks } }, workspace);
      if (!restored) workspace.cleanUp();
      workspace.clearUndo();
      workspace.scroll(0, 0);
    } finally {
      Blockly.Events.enable();
      applying = false;
    }
    loadedScriptId = scriptId;
    lastIds = nodeIds(stacks);
  }

  function commit() {
    if (pending) applyNow();
  }

  function render() {
    if (workspace) Blockly.svgResize(workspace);
  }

  function destroy() {
    destroyed = true;
    clearTimeout(timer);
    resizeObserver?.disconnect();
    host.removeEventListener('keydown', onKeyDown, true);
    try {
      workspace?.dispose();
    } catch {
      /* disposal is best-effort during page teardown */
    }
    workspace = null;
    host.innerHTML = '';
    host.classList.remove('blk-host');
  }

  start();

  return {
    load, commit, destroy, render,
    program: () => ({ stacks: collectStacks(), removed: [] }),
    get stacks() { return stacks; },
    get warnings() { return warnings; },
    get busy() { return applying; },
  };
}
