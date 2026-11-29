import test from 'node:test';
import assert from 'node:assert/strict';

import { NODE_LIBRARY, NODE_BY_TYPE } from '../public/flow/nodes.mjs';
import { FLOW_EXTRA_NODES } from '../public/flow/blocks-extra.mjs';
import { GAME_NODE_DEFS, GAME_NODE_BY_TYPE, gameNodeDef, defaultNodeConfig } from '../public/game/nodes.mjs';
import { blocksFromGraph, graphFromBlocks, paletteGroups } from '../public/blocks/model.mjs';
import { blankFlow, blankScript, flowId } from '../public/flow/schema.mjs';
import { compileFlow } from '../src/flow/compiler.js';
import { createFlowRuntime } from '../src/flow/runtime.js';

const gameExtras = GAME_NODE_DEFS.filter((def) => def.type.startsWith('x-'));
const flowOptions = { getDef: (type) => NODE_BY_TYPE.get(type) || null, profile: 'flow' };
const gameOptions = { getDef: gameNodeDef, profile: 'game' };

test('exactly 500 new blocks are registered, 250 per engine', () => {
  assert.equal(FLOW_EXTRA_NODES.length, 250);
  assert.equal(gameExtras.length, 250);
  assert.equal(FLOW_EXTRA_NODES.length + gameExtras.length, 500);
  assert.equal(new Set(FLOW_EXTRA_NODES.map((def) => def.type)).size, 250);
  assert.equal(new Set(gameExtras.map((def) => def.type)).size, 250);
  assert.equal(NODE_LIBRARY.filter((def) => def.type.startsWith('dcx-')).length, 250);
});

test('every Discord block carries a complete, ordered invoke spec', () => {
  for (const def of FLOW_EXTRA_NODES) {
    assert.equal(def.operation, 'discord.invoke', def.type);
    assert.ok(def.invoke && def.invoke.target && def.invoke.method, def.type);
    assert.match(def.invoke.method, /^[A-Za-z][A-Za-z0-9]*$/, def.type);
    assert.ok(['args', 'object', 'mixed'].includes(def.invoke.mode), def.type);
    assert.ok(def.title.length > 2, def.type);
    assert.ok(def.color, def.type);
    const hidden = new Map((def.fields || []).filter((field) => field.hidden).map((field) => [field.key, field.default]));
    assert.equal(hidden.get('dcTarget'), def.invoke.target, def.type);
    assert.equal(hidden.get('dcMethod'), def.invoke.method, def.type);
    assert.equal(hidden.get('dcMode'), def.invoke.mode, def.type);
    const keys = hidden.get('dcKeys');
    assert.ok(Array.isArray(keys), def.type);
    const declared = (def.fields || []).filter((field) => !field.hidden).map((field) => field.key);
    assert.deepEqual(keys, declared, `${def.type} argument order matches fields`);
    assert.equal(new Set(declared).size, declared.length, def.type);
    assert.equal(def.inputs.filter((pin) => pin.kind === 'exec').length, 1, def.type);
    assert.equal(def.outputs.filter((pin) => pin.kind === 'exec').length, 1, def.type);
  }
});

test('every game preset maps to a real base operation and exposes its knobs', () => {
  for (const def of gameExtras) {
    assert.ok(def.base !== undefined || def.preset, def.type);
    const base = def.preset?.base;
    assert.ok(GAME_NODE_BY_TYPE.has(base), `${def.type} -> ${base}`);
    assert.equal(def.defaults.__base, base, def.type);
    assert.deepEqual(def.defaults.__config, def.preset.config, def.type);
    const baseDef = GAME_NODE_BY_TYPE.get(base);
    assert.equal(def.inputs.length, baseDef.inputs.length, `${def.type} keeps base inputs`);
    assert.equal(def.outputs.length, baseDef.outputs.length, `${def.type} keeps base outputs`);
    const keys = (def.fields || []).map((field) => field.key);
    assert.equal(new Set(keys).size, keys.length, def.type);
    for (const [key, value] of Object.entries(def.preset.config)) {
      if (value && typeof value === 'object') continue;
      assert.ok(keys.includes(key), `${def.type} exposes ${key}`);
    }
    const defaults = defaultNodeConfig(def.type);
    assert.equal(defaults.__base, base);
  }
});

test('game presets use the same block shapes as their base nodes', () => {
  const preset = gameNodeDef('x-move-run-up');
  assert.ok(preset);
  assert.equal(preset.title, 'Run Up');
  assert.equal(preset.defaults.y, -260);
  assert.equal(defaultNodeConfig('x-move-run-up').y, -260);
  assert.equal(gameNodeDef('x-impulse-jump-normal').defaults.y, -360);
  assert.equal(gameNodeDef('x-var-add-score-10').defaults.amount, 10);
  assert.equal(gameNodeDef('x-gravity-zero-gravity').defaults.value, 0);
});

test('new blocks convert to stacks and back', () => {
  const script = {
    id: 's_blocks', name: 'Blocks', type: 'event', event: 'messageCreate',
    graph: {
      nodes: [
        { id: 'e1', type: 'event-message', x: 0, y: 0, config: {} },
        { id: 'd1', type: 'dcx-channel-topic', x: 200, y: 0, config: { topic: 'Welcome!' } },
        { id: 'd2', type: 'dcx-guild-emoji-create', x: 400, y: 0, config: { attachment: 'https://example.com/a.png', name: 'party' } },
      ],
      edges: [
        { id: 'w1', from: { node: 'e1', pin: 'next' }, to: { node: 'd1', pin: 'exec' }, kind: 'exec' },
        { id: 'w2', from: { node: 'd1', pin: 'next' }, to: { node: 'd2', pin: 'exec' }, kind: 'exec' },
      ],
    },
  };
  const { stacks, warnings } = blocksFromGraph(script, flowOptions);
  assert.equal(warnings.length, 0);
  const blocks = stacks[0][0].slots.next;
  assert.deepEqual(blocks.map((block) => block.type), ['dcx-channel-topic', 'dcx-guild-emoji-create']);
  assert.equal(blocks[0].fields.topic, 'Welcome!');
  const graph = graphFromBlocks(stacks, script, flowOptions);
  assert.ok(graph.edges.some((edge) => edge.from.node === 'e1' && edge.to.node === 'd1'));
  assert.ok(graph.edges.some((edge) => edge.from.node === 'd1' && edge.to.node === 'd2'));
  assert.equal(graph.nodes.find((node) => node.id === 'd1').config.topic, 'Welcome!');
});

test('a game preset round-trips with its tuned config', () => {
  const script = {
    id: 'gs_x', name: 'Preset', type: 'visual', trigger: 'update',
    graph: {
      nodes: [
        { id: 'u1', type: 'event.update', x: 0, y: 0, config: {} },
        { id: 'p1', type: 'x-move-run-up', x: 200, y: 0, config: { x: 0, y: -260 } },
      ],
      edges: [{ id: 'g1', from: { node: 'u1', pin: 'next' }, to: { node: 'p1', pin: 'exec' } }],
    },
  };
  const { stacks, warnings } = blocksFromGraph(script, gameOptions);
  assert.equal(warnings.length, 0);
  const preset = stacks[0][0].slots.next[0];
  assert.equal(preset.type, 'x-move-run-up');
  assert.equal(preset.fields.y, -260);
  const graph = graphFromBlocks(stacks, script, gameOptions);
  assert.ok(graph.edges.some((edge) => edge.from.node === 'u1' && edge.to.node === 'p1'));
  assert.equal(graph.nodes.find((node) => node.id === 'p1').config.__base, 'action.setVelocity');
});

test('the Flow compiler emits a validated discord.invoke call for a new block', () => {
  const flow = blankFlow('Block test');
  const script = blankScript('s_cmd', 'Topic', 'event');
  script.event = 'messageCreate';
  const entry = script.graph.nodes[0];
  const topic = { id: 'n_topic', type: 'dcx-channel-topic', x: 240, y: 120, config: { topic: 'Hello from blocks' } };
  script.graph.nodes.push(topic);
  script.graph.edges.push({ id: 'w_topic', from: { node: entry.id, pin: 'next' }, to: { node: 'n_topic', pin: 'exec' }, kind: 'exec' });
  flow.scripts = [script];
  const result = compileFlow(flow);
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  assert.match(result.code, /"discord\.invoke"/);
  assert.match(result.code, /"dcTarget": "channel"/);
  assert.match(result.code, /"dcMethod": "setTopic"/);
  assert.match(result.code, /"topic": "Hello from blocks"/);
});

test('both palettes expose the new categories', () => {
  const flow = paletteGroups(NODE_LIBRARY, 'flow');
  const flowCount = flow.reduce((sum, group) => sum + group.items.length, 0);
  assert.equal(flowCount, NODE_LIBRARY.filter((def) => !def.hidden).length);
  assert.ok(flow.some((group) => group.category === 'Members'));
  assert.ok(flow.some((group) => group.category === 'Automod'));
  const game = paletteGroups(GAME_NODE_DEFS, 'game');
  const gameCount = game.reduce((sum, group) => sum + group.items.length, 0);
  assert.equal(gameCount, GAME_NODE_DEFS.length);
  assert.ok(game.some((group) => group.category === 'Movement'));
  assert.ok(game.some((group) => group.category === 'Camera'));
  const search = paletteGroups(GAME_NODE_DEFS, 'game', 'knockback');
  assert.ok(search.reduce((sum, group) => sum + group.items.length, 0) >= 9);
});

test('discord.invoke executes the wrapped discord.js method and rejects missing ones', async () => {
  const calls = [];
  const channel = {
    id: 'c1',
    setTopic: async (topic) => { calls.push(topic); return { id: 'c1', topic }; },
  };
  const runtime = createFlowRuntime({ client: { channels: { cache: new Map([['c1', channel]]) } } });
  const result = await runtime.op({ channel }, 'discord.invoke', {
    dcTarget: 'channel', dcMethod: 'setTopic', dcMode: 'args', dcKeys: ['topic'], topic: 'Hello blocks',
  });
  assert.deepEqual(calls, ['Hello blocks']);
  assert.deepEqual(result, { result: { id: 'c1', topic: 'Hello blocks' } });
  await assert.rejects(
    () => runtime.op({ channel }, 'discord.invoke', { dcTarget: 'channel', dcMethod: 'notAMethod', dcMode: 'args', dcKeys: [] }),
    /not available/,
  );
});
