/* Cascade block-coding core.
 *
 * A block program is a lossless, editable projection of a node graph:
 *   hat / statement blocks form stacks, control blocks own nested slots, and
 *   data nodes become reporter blocks plugged into value sockets.
 *
 * Everything here is pure so the server tests can exercise conversion without
 * a DOM. The editor in ./editor.js only renders and mutates these structures.
 */

export const BLOCK_PROGRAM_VERSION = 1;

const EXEC = 'exec';
const MAX_REPORTER_DEPTH = 24;

const asArray = (value) => (Array.isArray(value) ? value : []);
const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

export function pinKind(pin) {
  if (!pin) return 'data';
  return pin.kind === EXEC || pin.type === EXEC ? EXEC : 'data';
}

export function execPins(def) {
  return asArray(def?.outputs).filter((pin) => pinKind(pin) === EXEC);
}

export function dataPins(def, direction = 'outputs') {
  return asArray(def?.[direction]).filter((pin) => pinKind(pin) !== EXEC);
}

export function defCategory(def) {
  return String(def?.category || (def?.trigger ? 'Events' : 'Blocks'));
}

export function isHat(def, profile) {
  if (!def) return false;
  if (profile === 'flow') return def.special === 'entry';
  return Boolean(def.trigger);
}

/** True when a definition runs inside an exec chain rather than producing a value. */
export function isStatement(def, profile) {
  if (!def) return false;
  if (isHat(def, profile)) return true;
  if (profile === 'flow') {
    if (['comment', 'group'].includes(def.special)) return false;
    if (def.special === 'data') return false;
  }
  return asArray(def.inputs).some((pin) => pinKind(pin) === EXEC);
}

/** A value block: no exec pins at all, used inside sockets. */
export function isReporter(def) {
  if (!def) return false;
  if (['comment', 'group'].includes(def.special)) return false;
  return execPins(def).length === 0 && !asArray(def.inputs).some((pin) => pinKind(pin) === EXEC);
}

/**
 * Describes how a control block nests. `slots` map a block slot id to the exec
 * output pin that feeds it. `continuation` is the pin that continues after the
 * nested slots; for loops that is `done`, for everything else `next`.
 */
export function controlLayout(def, profile) {
  if (!def) return null;
  if (profile === 'flow') {
    switch (def.special) {
      case 'branch':
        /* Permission and cooldown gates end in their own branches; there is no
           shared continuation pin. Empty sockets are wired to the next block. */
        if (def.type === 'command-permission') return { shape: 'if', slots: [{ id: 'allowed', pin: 'allowed', label: 'allowed' }, { id: 'denied', pin: 'denied', label: 'denied' }], continuation: null };
        if (def.type === 'command-cooldown') return { shape: 'if', slots: [{ id: 'allowed', pin: 'allowed', label: 'ready' }, { id: 'cooldown', pin: 'cooldown', label: 'on cooldown' }], continuation: null };
        return { shape: 'if', slots: [{ id: 'true', pin: 'true', label: 'then' }, { id: 'false', pin: 'false', label: 'else' }], continuation: null };
      case 'switch': return {
        shape: 'switch',
        slots: [
          { id: 'case1', pin: 'case1', label: 'case 1' }, { id: 'case2', pin: 'case2', label: 'case 2' },
          { id: 'case3', pin: 'case3', label: 'case 3' }, { id: 'default', pin: 'default', label: 'default' },
        ],
        continuation: null,
      };
      case 'loop': return { shape: 'loop', slots: [{ id: 'body', pin: 'body', label: 'for each' }], continuation: 'done' };
      case 'try': return { shape: 'try', slots: [{ id: 'body', pin: 'body', label: 'try' }, { id: 'catch', pin: 'catch', label: 'catch' }], continuation: null };
    }
    if (def.type === 'command-permission' || def.type === 'command-cooldown') {
      return {
        shape: 'if',
        slots: def.type === 'command-permission'
          ? [{ id: 'allowed', pin: 'allowed', label: 'allowed' }, { id: 'denied', pin: 'denied', label: 'denied' }]
          : [{ id: 'allowed', pin: 'allowed', label: 'ready' }, { id: 'cooldown', pin: 'cooldown', label: 'on cooldown' }],
        continuation: 'next',
      };
    }
    return null;
  }
  switch (def.type) {
    case 'action.branch': return { shape: 'if', slots: [{ id: 'true', pin: 'true', label: 'then' }, { id: 'false', pin: 'false', label: 'else' }], continuation: 'next' };
    case 'action.loop': return { shape: 'loop', slots: [{ id: 'body', pin: 'body', label: 'each' }], continuation: 'done' };
    default: return null;
  }
}

export function blockShape(def, profile) {
  if (!def) return 'statement';
  if (isHat(def, profile)) return 'hat';
  if (controlLayout(def, profile)) return 'control';
  if (isReporter(def)) return 'reporter';
  return 'statement';
}

export function fieldDefaults(def) {
  const config = {};
  for (const field of asArray(def?.fields)) {
    if (field.hidden) continue;
    if (field.default !== undefined) config[field.key] = field.default;
  }
  return config;
}

export function createBlock(def, profile, id) {
  const layout = controlLayout(def, profile);
  const block = {
    id: id || `blk_${Math.random().toString(36).slice(2, 10)}`,
    type: def.type,
    shape: blockShape(def, profile),
    fields: fieldDefaults(def),
    inputs: {},
    slots: {},
    outPin: null,
  };
  for (const slot of layout?.slots || []) block.slots[slot.id] = [];
  return block;
}

export function walkBlocks(blocks, visit, depth = 0) {
  for (const block of asArray(blocks)) {
    if (Array.isArray(block)) { walkBlocks(block, visit, depth); continue; }
    visit(block, depth);
    for (const pin of Object.keys(block.inputs || {})) {
      const socket = block.inputs[pin];
      if (socket?.block) walkBlocks([socket.block], visit, depth + 1);
    }
    for (const slot of Object.values(block.slots || {})) walkBlocks(slot, visit, depth + 1);
  }
}

export function cloneBlockDeep(block, makeId = (id) => id) {
  if (!block) return null;
  const copy = {
    ...block,
    id: makeId(block.id),
    fields: { ...block.fields },
    inputs: {},
    slots: {},
  };
  for (const [pin, socket] of Object.entries(block.inputs || {})) {
    copy.inputs[pin] = socket?.block
      ? { kind: 'block', block: cloneBlockDeep(socket.block, makeId) }
      : { ...socket };
  }
  for (const [slot, list] of Object.entries(block.slots || {})) copy.slots[slot] = asArray(list).map((child) => cloneBlockDeep(child, makeId));
  return copy;
}

/* -------------------------------------------------------------------------- */
/* Graph -> blocks                                                            */
/* -------------------------------------------------------------------------- */

function graphIndex(graph) {
  const nodes = asArray(graph?.nodes);
  const edges = asArray(graph?.edges).filter((edge) => edge?.from?.node && edge?.to?.node && edge?.from?.pin && edge?.to?.pin);
  return { nodes, edges };
}

/**
 * Converts one script graph into block stacks.
 * Returns { stacks, warnings } where stacks contains hats first, then loose
 * statements. Reporters are attached to sockets.
 */
export function blocksFromGraph(script, { getDef, profile = 'flow' } = {}) {
  const def = (type) => (typeof getDef === 'function' ? getDef(type) : getDef?.get?.(type)) || null;
  const { nodes, edges } = graphIndex(script?.graph);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const incomingExec = new Map();
  const incomingData = new Map();
  for (const edge of edges) {
    const source = byId.get(edge.from.node);
    const target = byId.get(edge.to.node);
    if (!source || !target) continue;
    const fromPin = [...asArray(def(source.type)?.outputs)].find((pin) => pin.id === edge.from.pin);
    const toPin = [...asArray(def(target.type)?.inputs)].find((pin) => pin.id === edge.to.pin);
    const kind = fromPin && pinKind(fromPin) === EXEC ? EXEC : (toPin && pinKind(toPin) === EXEC ? EXEC : 'data');
    if (kind === EXEC) {
      const key = `${edge.to.node}:${edge.to.pin}`;
      if (!incomingExec.has(key)) incomingExec.set(key, edge);
    } else {
      const key = `${edge.to.node}:${edge.to.pin}`;
      if (!incomingData.has(key)) incomingData.set(key, edge);
    }
  }
  const outEdge = (nodeId, pinId) => edges.find((edge) => edge.from.node === nodeId && edge.from.pin === pinId) || null;
  const outNode = (nodeId, pinId) => outEdge(nodeId, pinId)?.to?.node || null;
  const warnings = [];
  const used = new Set();
  const placed = new Set();

  const reporterCache = new Map();

  function nodeTitle(id) {
    const node = byId.get(id);
    return def(node?.type)?.title || node?.type || id;
  }

  function valueSocket(targetNode, pinId, depth) {
    const edge = incomingData.get(`${targetNode.id}:${pinId}`);
    if (edge) {
      const source = byId.get(edge.from.node);
      if (!source) return null;
      return { kind: 'block', block: reporter(source, edge.from.pin, depth + 1) };
    }
    const config = targetNode.config || {};
    if (config[pinId] !== undefined) return { kind: 'literal', value: config[pinId] };
    const defs = def(targetNode.type);
    const pin = asArray(defs?.inputs).find((item) => item.id === pinId);
    if (pin?.default !== undefined) return { kind: 'literal', value: pin.default };
    return null;
  }

  function reporter(source, outPin, depth) {
    const sourceDef = def(source.type);
    if (!sourceDef) {
      warnings.push(`Unknown block type “${source.type}” (${source.id})`);
      return { id: `unknown_${source.id}`, type: source.type, shape: 'reporter', fields: {}, inputs: {}, slots: {}, outPin };
    }
    const key = `${source.id}:${outPin}`;
    if (reporterCache.has(key)) return cloneBlockDeep(reporterCache.get(key));
    if (depth > MAX_REPORTER_DEPTH) {
      warnings.push(`Value chain below “${nodeTitle(source.id)}” is too deep to show as blocks.`);
      return { id: `deep_${source.id}`, type: source.type, shape: 'reporter', fields: {}, inputs: {}, slots: {}, outPin, error: 'depth' };
    }
    /* Actions with exec pins are evaluated in the chain; reference them rather
       than duplicating their side effects into a value socket. */
    if (!isReporter(sourceDef)) {
      return { id: `ref_${source.id}_${outPin}`, type: source.type, shape: 'reporter', ref: source.id, outPin, fields: {}, inputs: {}, slots: {} };
    }
    const block = createBlock(sourceDef, profile, source.id);
    block.shape = 'reporter';
    block.outPin = outPin;
    block.fields = { ...fieldDefaults(sourceDef), ...pickConfig(source.config, sourceDef) };
    block.inputs = {};
    for (const pin of dataPins(sourceDef, 'inputs')) {
      const socket = valueSocket(source, pin.id, depth);
      if (socket) block.inputs[pin.id] = socket;
    }
    reporterCache.set(key, cloneBlockDeep(block));
    return block;
  }

  function pickConfig(config, sourceDef) {
    const out = {};
    for (const field of asArray(sourceDef?.fields)) {
      if (field.hidden) continue;
      if (config?.[field.key] !== undefined) out[field.key] = config[field.key];
    }
    for (const pin of dataPins(sourceDef, 'inputs')) {
      if (config?.[pin.id] !== undefined) out[pin.id] = config[pin.id];
    }
    return out;
  }

  function statementBlock(node) {
    const nodeType = def(node.type);
    const block = createBlock(nodeType, profile, node.id);
    block.fields = { ...fieldDefaults(nodeType), ...pickConfig(node.config, nodeType) };
    for (const pin of dataPins(nodeType, 'inputs')) {
      /* Literals are kept too: Blockly renders them as inline value blocks in
         the socket, so a typed value and an attached block share one place. */
      const socket = valueSocket(node, pin.id, 0);
      if (socket?.kind === 'block' || socket?.kind === 'literal') block.inputs[pin.id] = socket;
    }
    return block;
  }

  function chain(startId, stop, active) {
    const list = [];
    let id = startId;
    while (id && !stop.has(id) && !active.has(id)) {
      const node = byId.get(id);
      if (!node) break;
      const nodeType = def(node.type);
      if (!nodeType) {
        warnings.push(`Skipped unknown node “${id}”`);
        break;
      }
      if (used.has(id) && !isHat(nodeType, profile)) {
        const jump = { id: `jump_${id}_${list.length}`, type: node.type, shape: 'jump', ref: id, fields: {}, inputs: {}, slots: {}, outPin: null };
        list.push(jump);
        warnings.push(`“${nodeTitle(id)}” is reached twice; the second path continues at the existing block.`);
        break;
      }
      used.add(id);
      placed.add(id);
      const block = statementBlock(node);
      list.push(block);
      active.add(id);
      const layout = controlLayout(nodeType, profile);
      if (layout) {
        const continuationPin = layout.continuation;
        const nextId = outNode(id, continuationPin);
        for (const slot of layout.slots) {
          const target = outNode(id, slot.pin);
          const slotStop = new Set(stop);
          if (nextId) slotStop.add(nextId);
          block.slots[slot.id] = chain(target, slotStop, new Set(active));
        }
        active.delete(id);
        id = nextId;
      } else {
        active.delete(id);
        id = outNode(id, 'next');
      }
    }
    return list;
  }

  const stacks = [];
  const entryNodes = nodes.filter((node) => isHat(def(node.type), profile));
  for (const node of entryNodes) {
    const layout = controlLayout(def(node.type), profile);
    if (layout) {
      /* Runtimes can put a control node at the entry; still show it as a stack. */
      stacks.push(...chain(node.id, new Set(), new Set()));
      continue;
    }
    if (used.has(node.id)) continue;
    const block = statementBlock(node);
    used.add(node.id);
    placed.add(node.id);
    block.shape = 'hat';
    block.slots = { next: chain(outNode(node.id, 'next'), new Set(), new Set([node.id])) };
    stacks.push([block]);
  }

  /* Executable nodes left out of every entry (orphans) still need to be editable. */
  for (const node of nodes) {
    if (placed.has(node.id)) continue;
    const nodeType = def(node.type);
    if (!nodeType || !isStatement(nodeType, profile) || isHat(nodeType, profile)) continue;
    const incoming = asArray(nodeType.inputs).find((pin) => pinKind(pin) === EXEC);
    if (incoming && incomingExec.has(`${node.id}:${incoming.id}`)) continue;
    const root = chain(node.id, new Set(), new Set());
    if (root.length) stacks.push(root);
  }

  for (const node of nodes) {
    if (placed.has(node.id)) continue;
    const nodeType = def(node.type);
    if (!nodeType || isReporter(nodeType) || ['comment', 'group'].includes(nodeType.special)) continue;
    if (asArray(nodeType.outputs).some((pin) => pinKind(pin) === EXEC)) {
      warnings.push(`“${nodeTitle(node.id)}” is not connected to an entry and cannot be shown in a stack.`);
    }
  }

  return { stacks, warnings, version: BLOCK_PROGRAM_VERSION };
}

/* -------------------------------------------------------------------------- */
/* Blocks -> graph                                                            */
/* -------------------------------------------------------------------------- */

const edgeKey = (from, to) => `${from.node}:${from.pin}->${to.node}:${to.pin}`;

/**
 * Rebuilds the script graph from block stacks. Existing node objects are kept
 * (so positions, ids and unknown config survive) and exec edges are rebuilt.
 * Data edges for reporters are rebuilt; other data edges are preserved.
 */
export function graphFromBlocks(stacks, script, { getDef, profile = 'flow', removed = [] } = {}) {
  const def = (type) => (typeof getDef === 'function' ? getDef(type) : getDef?.get?.(type)) || null;
  const sourceGraph = asObject(script?.graph);
  const originalNodes = asArray(sourceGraph.nodes).filter((node) => !removed.includes(node.id));
  const nodeMap = new Map(originalNodes.map((node) => [node.id, { ...node, config: { ...(node.config || {}) } }]));
  const oldEdges = asArray(sourceGraph.edges).filter((edge) => !removed.includes(edge?.from?.node) && !removed.includes(edge?.to?.node));
  const newEdges = [];
  const seen = new Set();
  const reachable = new Set();
  let cursorX = 80;
  let cursorY = 80;
  const maxY = originalNodes.reduce((max, node) => Math.max(max, Number(node.y) || 0), 0);

  function ensureNode(block) {
    if (!block || block.ref) {
      if (block?.ref) reachable.add(block.ref);
      return block?.ref || block?.id || null;
    }
    const existing = nodeMap.get(block.id);
    if (existing) {
      reachable.add(existing.id);
      return existing.id;
    }
    const type = block.type;
    if (!def(type)) return null;
    const node = {
      id: block.id,
      type,
      x: cursorX,
      y: maxY + 60 + cursorY,
      config: { ...(def(type).defaults || {}), ...fieldDefaults(def(type)) },
    };
    cursorY += 130;
    if (cursorY > 620) { cursorY = 80; cursorX += 280; }
    nodeMap.set(node.id, node);
    reachable.add(node.id);
    return node.id;
  }

  function addEdge(from, to, kind) {
    if (!from?.node || !to?.node || from.node === to.node) return;
    const key = edgeKey(from, to);
    if (seen.has(key)) return;
    seen.add(key);
    newEdges.push({
      id: `e_${Math.random().toString(36).slice(2, 10)}`,
      from: { node: from.node, pin: from.pin },
      to: { node: to.node, pin: to.pin },
      kind,
    });
  }

  function applyFields(block, nodeId) {
    const node = nodeMap.get(nodeId);
    const nodeDef = def(block.type);
    if (!node || !nodeDef) return;
    node.type = block.type;
    const config = { ...(node.config || {}) };
    for (const field of asArray(nodeDef.fields)) {
      if (field.hidden) continue;
      if (block.fields && Object.prototype.hasOwnProperty.call(block.fields, field.key)) config[field.key] = block.fields[field.key];
    }
    for (const [key, value] of Object.entries(nodeDef.defaults || {})) {
      if (key.startsWith('__')) config[key] = value;
    }
    for (const pin of dataPins(nodeDef, 'inputs')) {
      const socket = block.inputs?.[pin.id];
      if (socket?.kind === 'literal') config[pin.id] = socket.value;
      else if (socket?.kind === 'block') delete config[pin.id];
      else if (block.shape !== 'reporter') {
        /* Empty socket: keep a value edited in the inspector, otherwise fall
           back to the definition default instead of a stale literal. */
        const ownField = block.fields && Object.prototype.hasOwnProperty.call(block.fields, pin.id);
        if (ownField) continue;
        const field = asArray(nodeDef.fields).find((item) => item.key === pin.id);
        if (field?.default !== undefined) config[pin.id] = field.default;
        else delete config[pin.id];
      }
    }
    node.config = config;
  }

  function connectSocket(block, nodeId) {
    const nodeDef = def(block.type);
    for (const pin of dataPins(nodeDef, 'inputs')) {
      const socket = block.inputs?.[pin.id];
      if (socket?.kind !== 'block' || !socket.block) continue;
      const sourceId = ensureNode(socket.block);
      if (!sourceId) continue;
      addEdge({ node: sourceId, pin: socket.block.outPin || asArray(def(socket.block.type)?.outputs)[0]?.id || 'value' }, { node: nodeId, pin: pin.id }, 'data');
      if (socket.block.shape === 'reporter' && !socket.block.ref) applyFields(socket.block, sourceId);
      connectSocket(socket.block, sourceId);
    }
  }

  function connectExecution(blocks, incoming, continuation) {
    let cursor = incoming;
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index];
      const nodeId = ensureNode(block);
      if (!nodeId) continue;
      const nodeDef = def(block.type);
      if (!nodeDef) continue;
      if (block.shape === 'jump') {
        if (cursor) addEdge(cursor, { node: nodeId, pin: asArray(nodeDef.inputs).find((pin) => pinKind(pin) === EXEC)?.id || 'exec' }, 'exec');
        cursor = null;
        break;
      }
      if (cursor) addEdge(cursor, { node: nodeId, pin: asArray(nodeDef.inputs).find((pin) => pinKind(pin) === EXEC)?.id || 'exec' }, 'exec');
      applyFields(block, nodeId);
      connectSocket(block, nodeId);
      const layout = controlLayout(nodeDef, profile);
      if (layout) {
        const nextBlock = blocks[index + 1];
        const nextTarget = nextBlock ? { node: ensureNode(nextBlock), pin: asArray(def(nextBlock.type)?.inputs).find((pin) => pinKind(pin) === EXEC)?.id || 'exec' } : continuation;
        for (const slot of layout.slots) {
          const list = asArray(block.slots?.[slot.id]);
          if (layout.shape === 'loop' && slot.id === 'body') {
            connectExecution(list, { node: nodeId, pin: slot.pin }, null);
          } else {
            connectExecution(list, { node: nodeId, pin: slot.pin }, nextTarget);
          }
        }
        if (layout.shape === 'loop') {
          const done = nextTarget || (blocks[index + 1] ? { node: ensureNode(blocks[index + 1]), pin: 'exec' } : null);
          if (done) addEdge({ node: nodeId, pin: layout.continuation }, done, 'exec');
          cursor = null;
        } else {
          cursor = null;
        }
      } else {
        cursor = { node: nodeId, pin: asArray(nodeDef.outputs).find((pin) => pinKind(pin) === EXEC)?.id || 'next' };
      }
    }
    if (cursor && continuation) addEdge(cursor, continuation, 'exec');
  }

  for (const stack of asArray(stacks)) {
    for (const block of stack) {
      const nodeDef = def(block.type);
      if (!nodeDef) continue;
      if (block.shape === 'hat') {
        const nodeId = ensureNode(block);
        if (!nodeId) continue;
        applyFields(block, nodeId);
        connectSocket(block, nodeId);
        const nextPin = asArray(nodeDef.outputs).find((pin) => pinKind(pin) === EXEC)?.id || 'next';
        connectExecution(asArray(block.slots?.next), { node: nodeId, pin: nextPin }, null);
      } else {
        connectExecution([block], null, null);
      }
    }
  }

  /* Keep data edges that do not belong to a socket the blocks now own, so
     unwired-but-saved connections are not silently destroyed. */
  const rebuiltDataPins = new Set(newEdges.filter((edge) => edge.kind === 'data').map((edge) => `${edge.to.node}:${edge.to.pin}`));
  for (const edge of oldEdges) {
    if (edge.kind === 'exec') continue;
    if (rebuiltDataPins.has(`${edge.to.node}:${edge.to.pin}`)) continue;
    if (removed.includes(edge.from.node) || removed.includes(edge.to.node)) continue;
    if (!nodeMap.has(edge.from.node) || !nodeMap.has(edge.to.node)) continue;
    const key = edgeKey(edge.from, edge.to);
    if (seen.has(key)) continue;
    seen.add(key);
    newEdges.push(edge);
  }

  return {
    nodes: [...nodeMap.values()].filter((node) => reachable.has(node.id) || !removed.includes(node.id)),
    edges: newEdges,
    removed: [...removed],
  };
}

/** Counts blocks by type, used by the palette and tests. */
export function paletteGroups(defs, profile = 'flow', query = '') {
  const needle = String(query || '').trim().toLowerCase();
  const groups = new Map();
  for (const definition of asArray(defs)) {
    if (!definition?.type) continue;
    if (definition.hidden) continue;
    const haystack = `${definition.title} ${definition.type} ${defCategory(definition)} ${definition.description || ''}`.toLowerCase();
    if (needle && !haystack.includes(needle)) continue;
    const category = defCategory(definition);
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push(definition);
  }
  return [...groups.entries()].map(([category, items]) => ({ category, items: items.sort((a, b) => String(a.title).localeCompare(String(b.title))) }));
}

export function collectBlockIds(stacks) {
  const ids = [];
  for (const stack of asArray(stacks)) walkBlocks(stack, (block) => { if (block?.id) ids.push(block.id); });
  return ids;
}
