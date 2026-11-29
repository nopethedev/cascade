import test from 'node:test';
import assert from 'node:assert/strict';

import { NODE_LIBRARY, NODE_BY_TYPE } from '../public/flow/nodes.mjs';
import { GAME_NODE_DEFS, gameNodeDef } from '../public/game/nodes.mjs';
import {
  blocksFromGraph, graphFromBlocks, paletteGroups, controlLayout, blockShape,
  collectBlockIds, walkBlocks, isReporter,
} from '../public/blocks/model.mjs';

const flowDef = (type) => NODE_BY_TYPE.get(type) || null;
const gameDef = (type) => gameNodeDef(type);
const flowOptions = { getDef: flowDef, profile: 'flow' };
const gameOptions = { getDef: gameDef, profile: 'game' };

function execEdges(graph) {
  return graph.edges.filter((edge) => edge.kind === 'exec').length;
}

function flowScript(nodes, edges, type = 'event') {
  return {
    id: 's_test', name: 'Test', type, event: 'messageCreate',
    graph: { nodes, edges, groups: [], comments: [], bookmarks: [] },
  };
}

test('flow graph converts to a nested block stack with reporters', () => {
  const nodes = [
    { id: 'e1', type: 'event-message', x: 0, y: 0, config: {} },
    { id: 't1', type: 'text', x: 0, y: 200, config: { value: 'hello' } },
    { id: 'r1', type: 'message-reply', x: 200, y: 0, config: { mention: true } },
    { id: 'b1', type: 'branch', x: 400, y: 0, config: { condition: true } },
    { id: 'r2', type: 'message-send', x: 600, y: 0, config: {} },
    { id: 'r3', type: 'message-send', x: 600, y: 200, config: {} },
  ];
  const edges = [
    { id: 'w1', from: { node: 'e1', pin: 'next' }, to: { node: 'r1', pin: 'exec' }, kind: 'exec' },
    { id: 'w2', from: { node: 't1', pin: 'value' }, to: { node: 'r1', pin: 'content' }, kind: 'data' },
    { id: 'w3', from: { node: 'r1', pin: 'next' }, to: { node: 'b1', pin: 'exec' }, kind: 'exec' },
    { id: 'w4', from: { node: 'b1', pin: 'true' }, to: { node: 'r2', pin: 'exec' }, kind: 'exec' },
    { id: 'w5', from: { node: 'b1', pin: 'false' }, to: { node: 'r3', pin: 'exec' }, kind: 'exec' },
    { id: 'w6', from: { node: 'e1', pin: 'channel' }, to: { node: 'r2', pin: 'channel' }, kind: 'data' },
  ];
  const { stacks, warnings } = blocksFromGraph(flowScript(nodes, edges), flowOptions);
  assert.equal(warnings.length, 0);
  assert.equal(stacks.length, 1);
  const hat = stacks[0][0];
  assert.equal(hat.shape, 'hat');
  assert.equal(hat.type, 'event-message');
  const next = hat.slots.next;
  assert.deepEqual(next.map((block) => block.type), ['message-reply', 'branch']);
  assert.equal(next[0].inputs.content.block.type, 'text');
  assert.equal(next[0].fields.mention, true);
  assert.deepEqual(next[1].slots.true.map((b) => b.type), ['message-send']);
  assert.deepEqual(next[1].slots.false.map((b) => b.type), ['message-send']);
  assert.deepEqual(collectBlockIds(stacks).filter((id) => !id.startsWith('ref_')).sort(), ['b1', 'e1', 'r1', 'r2', 'r3', 't1'].sort());

  const graph = graphFromBlocks(stacks, flowScript(nodes, edges), flowOptions);
  const byKey = new Set(graph.edges.map((edge) => `${edge.from.node}:${edge.from.pin}->${edge.to.node}:${edge.to.pin}`));
  assert.ok(byKey.has('e1:next->r1:exec'));
  assert.ok(byKey.has('r1:next->b1:exec'));
  assert.ok(byKey.has('b1:true->r2:exec'));
  assert.ok(byKey.has('b1:false->r3:exec'));
  assert.ok(byKey.has('t1:value->r1:content'));
  assert.ok(byKey.has('e1:channel->r2:channel'), 'pass-through data edge is preserved');
  assert.equal(graph.nodes.length, nodes.length);
});

test('flow loops keep their body nested and continue after done', () => {
  const nodes = [
    { id: 'e1', type: 'event-message', x: 0, y: 0, config: {} },
    { id: 'l1', type: 'loop-each', x: 200, y: 0, config: { limit: 50 } },
    { id: 'a1', type: 'log', x: 400, y: 0, config: {} },
    { id: 'a2', type: 'log', x: 600, y: 0, config: { message: 'done' } },
    { id: 'arr', type: 'array-value', x: 0, y: 200, config: { items: [1, 2] } },
  ];
  const edges = [
    { id: 'w1', from: { node: 'e1', pin: 'next' }, to: { node: 'l1', pin: 'exec' }, kind: 'exec' },
    { id: 'w2', from: { node: 'l1', pin: 'body' }, to: { node: 'a1', pin: 'exec' }, kind: 'exec' },
    { id: 'w3', from: { node: 'l1', pin: 'done' }, to: { node: 'a2', pin: 'exec' }, kind: 'exec' },
    { id: 'w4', from: { node: 'arr', pin: 'value' }, to: { node: 'l1', pin: 'items' }, kind: 'data' },
  ];
  const { stacks, warnings } = blocksFromGraph(flowScript(nodes, edges), flowOptions);
  assert.equal(warnings.length, 0);
  const next = stacks[0][0].slots.next;
  assert.deepEqual(next.map((block) => block.type), ['loop-each', 'log']);
  assert.equal(next[0].slots.body.length, 1);
  assert.equal(next[0].inputs.items.block.type, 'array-value');

  const graph = graphFromBlocks(stacks, flowScript(nodes, edges), flowOptions);
  const keys = new Set(graph.edges.map((edge) => `${edge.from.node}:${edge.from.pin}->${edge.to.node}:${edge.to.pin}`));
  assert.ok(keys.has('l1:body->a1:exec'));
  assert.ok(keys.has('l1:done->a2:exec'));
  assert.ok(keys.has('arr:value->l1:items'));
  assert.equal(graph.edges.filter((edge) => edge.kind === 'exec' && edge.from.node === 'a1').length, 0, 'loop bodies auto-repeat');
});

test('a value produced by an executed node becomes a reference, not a duplicate', () => {
  const nodes = [
    { id: 'e1', type: 'event-interaction', x: 0, y: 0, config: {} },
    { id: 'q1', type: 'db-get', x: 200, y: 0, config: { collection: 'users' } },
    { id: 'r1', type: 'message-send', x: 400, y: 0, config: {} },
  ];
  const edges = [
    { id: 'w1', from: { node: 'e1', pin: 'next' }, to: { node: 'q1', pin: 'exec' }, kind: 'exec' },
    { id: 'w2', from: { node: 'q1', pin: 'next' }, to: { node: 'r1', pin: 'exec' }, kind: 'exec' },
    { id: 'w3', from: { node: 'q1', pin: 'value' }, to: { node: 'r1', pin: 'content' }, kind: 'data' },
  ];
  const { stacks, warnings } = blocksFromGraph(flowScript(nodes, edges), flowOptions);
  assert.equal(warnings.length, 0);
  const reply = stacks[0][0].slots.next[1];
  assert.equal(reply.inputs.content.block.shape, 'reporter');
  assert.equal(reply.inputs.content.block.ref, 'q1');
  assert.equal(collectBlockIds(stacks).filter((id) => id === 'q1').length, 1, 'the action appears once');
  const graph = graphFromBlocks(stacks, flowScript(nodes, edges), flowOptions);
  assert.ok(graph.edges.some((edge) => edge.from.node === 'q1' && edge.from.pin === 'value' && edge.to.node === 'r1' && edge.to.pin === 'content'));
});

test('game visual scripts convert both ways with triggers and branches', () => {
  const script = {
    id: 'gs1', name: 'Player', type: 'visual', trigger: 'update',
    graph: {
      nodes: [
        { id: 'u1', type: 'event.update', x: 0, y: 0, config: {} },
        { id: 'b1', type: 'action.branch', x: 200, y: 0, config: {} },
        { id: 'v1', type: 'action.setVelocity', x: 400, y: 0, config: { x: 120, y: 0 } },
        { id: 'a1', type: 'action.playSound', x: 400, y: 160, config: { assetId: 'jump' } },
        { id: 'k1', type: 'input.keyPressed', x: 0, y: 220, config: { key: 'Space' } },
      ],
      edges: [
        { id: 'g1', from: { node: 'u1', pin: 'next' }, to: { node: 'b1', pin: 'exec' } },
        { id: 'g2', from: { node: 'b1', pin: 'true' }, to: { node: 'v1', pin: 'exec' } },
        { id: 'g3', from: { node: 'b1', pin: 'false' }, to: { node: 'a1', pin: 'exec' } },
        { id: 'g4', from: { node: 'k1', pin: 'value' }, to: { node: 'b1', pin: 'condition' } },
      ],
    },
  };
  const { stacks, warnings } = blocksFromGraph(script, gameOptions);
  assert.equal(warnings.length, 0);
  const hat = stacks[0][0];
  assert.equal(hat.shape, 'hat');
  assert.equal(hat.type, 'event.update');
  const branch = hat.slots.next[0];
  assert.equal(branch.type, 'action.branch');
  assert.equal(branch.inputs.condition.block.type, 'input.keyPressed');
  assert.equal(branch.slots.true[0].type, 'action.setVelocity');
  assert.equal(branch.slots.false[0].type, 'action.playSound');
  assert.equal(branch.slots.true[0].fields.x, 120);

  const graph = graphFromBlocks(stacks, script, gameOptions);
  const keys = new Set(graph.edges.map((edge) => `${edge.from.node}:${edge.from.pin}->${edge.to.node}:${edge.to.pin}`));
  assert.ok(keys.has('u1:next->b1:exec'));
  assert.ok(keys.has('b1:true->v1:exec'));
  assert.ok(keys.has('b1:false->a1:exec'));
  assert.ok(keys.has('k1:value->b1:condition'));
  assert.equal(graph.nodes.length, 5);
});

test('removing a block removes its node and incident edges', () => {
  const nodes = [
    { id: 'e1', type: 'event-message', x: 0, y: 0, config: {} },
    { id: 'a1', type: 'log', x: 200, y: 0, config: {} },
    { id: 'a2', type: 'log', x: 400, y: 0, config: {} },
  ];
  const edges = [
    { id: 'w1', from: { node: 'e1', pin: 'next' }, to: { node: 'a1', pin: 'exec' }, kind: 'exec' },
    { id: 'w2', from: { node: 'a1', pin: 'next' }, to: { node: 'a2', pin: 'exec' }, kind: 'exec' },
  ];
  const script = flowScript(nodes, edges);
  const { stacks } = blocksFromGraph(script, flowOptions);
  const list = stacks[0][0].slots.next;
  list.splice(0, 1);
  const graph = graphFromBlocks(stacks, script, { ...flowOptions, removed: ['a1'] });
  assert.deepEqual(graph.nodes.map((node) => node.id).sort(), ['a2', 'e1']);
  assert.equal(graph.edges.length, 1);
  assert.equal(graph.edges[0].from.node, 'e1');
  assert.equal(graph.edges[0].to.node, 'a2');
});

test('every statement and control definition has a valid block shape', () => {
  for (const definition of NODE_LIBRARY) {
    if (['comment', 'group'].includes(definition.special)) continue;
    const shape = blockShape(definition, 'flow');
    assert.ok(['hat', 'statement', 'control', 'reporter'].includes(shape), `${definition.type} -> ${shape}`);
    const layout = controlLayout(definition, 'flow');
    if (layout) {
      assert.ok(layout.slots.length, `${definition.type} needs slots`);
      for (const slot of layout.slots) {
        assert.ok((definition.outputs || []).some((pin) => pin.id === slot.pin), `${definition.type}.${slot.pin} pin exists`);
      }
      if (layout.continuation) assert.ok((definition.outputs || []).some((pin) => pin.id === layout.continuation), `${definition.type}.${layout.continuation} continues`);
    }
  }
  for (const definition of GAME_NODE_DEFS) {
    const shape = blockShape(definition, 'game');
    assert.ok(['hat', 'statement', 'control', 'reporter'].includes(shape), `${definition.type} -> ${shape}`);
    if (definition.type === 'action.branch' || definition.type === 'action.loop') assert.ok(controlLayout(definition, 'game'));
  }
});

test('the palette groups definitions by category and honours search', () => {
  const flow = paletteGroups(NODE_LIBRARY, 'flow');
  assert.ok(flow.length > 8);
  assert.equal(flow.reduce((sum, group) => sum + group.items.length, 0), NODE_LIBRARY.filter((def) => !def.hidden).length);
  const discord = paletteGroups(NODE_LIBRARY, 'flow', 'discord');
  assert.ok(discord.length >= 1);
  assert.ok(discord.every((group) => group.items.length > 0));
});

test('reporter blocks carry their chosen output pin', () => {
  const nodes = [
    { id: 'e1', type: 'event-message', x: 0, y: 0, config: {} },
    { id: 'i1', type: 'guild-info', x: 0, y: 200, config: {} },
    { id: 'm1', type: 'message-send', x: 200, y: 0, config: {} },
  ];
  const edges = [
    { id: 'w1', from: { node: 'e1', pin: 'next' }, to: { node: 'm1', pin: 'exec' }, kind: 'exec' },
    { id: 'w2', from: { node: 'i1', pin: 'name' }, to: { node: 'm1', pin: 'content' }, kind: 'data' },
  ];
  const { stacks } = blocksFromGraph(flowScript(nodes, edges), flowOptions);
  const reply = stacks[0][0].slots.next[0];
  assert.equal(reply.inputs.content.block.outPin, 'name');
  const graph = graphFromBlocks(stacks, flowScript(nodes, edges), flowOptions);
  const edge = graph.edges.find((item) => item.to.node === 'm1' && item.to.pin === 'content');
  assert.deepEqual(edge.from, { node: 'i1', pin: 'name' });
});

test('walkBlocks visits nested slots and sockets once per placement', () => {
  const nodes = [
    { id: 'e1', type: 'event-message', x: 0, y: 0, config: {} },
    { id: 'b1', type: 'branch', x: 200, y: 0, config: {} },
    { id: 'a1', type: 'log', x: 400, y: 0, config: {} },
    { id: 't1', type: 'text', x: 0, y: 200, config: { value: 'x' } },
  ];
  const edges = [
    { id: 'w1', from: { node: 'e1', pin: 'next' }, to: { node: 'b1', pin: 'exec' }, kind: 'exec' },
    { id: 'w2', from: { node: 'b1', pin: 'true' }, to: { node: 'a1', pin: 'exec' }, kind: 'exec' },
    { id: 'w3', from: { node: 't1', pin: 'value' }, to: { node: 'a1', pin: 'message' }, kind: 'data' },
  ];
  const { stacks } = blocksFromGraph(flowScript(nodes, edges), flowOptions);
  const seen = [];
  walkBlocks(stacks, (block) => seen.push(block.type));
  assert.deepEqual(seen.sort(), ['branch', 'event-message', 'log', 'text'].sort());
  assert.equal(isReporter(flowDef('text')), true);
  assert.equal(flowDef('text').type, 'text');
});

import { blockDefinition } from '../public/blocks/editor.js';

const argsOf = (json) => Object.keys(json).filter((key) => key.startsWith('args')).flatMap((key) => json[key]);

test('logic blocks expose value sockets instead of typed-only fields', () => {
  const branch = blockDefinition(flowDef('branch'), 'flow');
  const branchArgs = argsOf(branch);
  const condition = branchArgs.find((arg) => arg.name === 'V_condition');
  assert.equal(condition?.type, 'input_value');
  assert.equal(condition.shadow.type, 'cascade_boolean');
  assert.equal(condition.shadow.fields.BOOL, true);
  assert.equal(branchArgs.some((arg) => arg.name === 'F_condition'), false);

  const compare = blockDefinition(flowDef('compare'), 'flow');
  const compareArgs = argsOf(compare);
  assert.deepEqual(
    compareArgs.filter((arg) => arg.type === 'input_value').map((arg) => arg.name).sort(),
    ['V_a', 'V_b'],
  );
  assert.equal(compareArgs.some((arg) => arg.name === 'F_a' || arg.name === 'F_b'), false);
  assert.ok(compareArgs.some((arg) => arg.name === 'F_operator'));
  assert.equal(compareArgs.find((arg) => arg.name === 'V_a').shadow.type, 'cascade_literal');

  const gameCompare = blockDefinition(gameDef('data.compare'), 'game');
  assert.deepEqual(
    argsOf(gameCompare).filter((arg) => arg.type === 'input_value').map((arg) => arg.name).sort(),
    ['V_a', 'V_b'],
  );
});

test('a compare value plugs into a branch condition and survives the round trip', () => {
  const script = {
    id: 's1', type: 'flow',
    graph: {
      nodes: [
        { id: 'entry', type: 'event-ready', x: 0, y: 0, config: {} },
        { id: 'if', type: 'branch', x: 240, y: 0, config: { condition: false } },
        { id: 'cmp', type: 'compare', x: 480, y: 40, config: { operator: '==', a: 'x', b: 'y' } },
        { id: 'act', type: 'log', x: 240, y: 180, config: {} },
      ],
      edges: [
        { id: 'e1', from: { node: 'entry', pin: 'next' }, to: { node: 'if', pin: 'exec' }, kind: 'exec' },
        { id: 'e2', from: { node: 'cmp', pin: 'value' }, to: { node: 'if', pin: 'condition' }, kind: 'data' },
        { id: 'e3', from: { node: 'if', pin: 'true' }, to: { node: 'act', pin: 'exec' }, kind: 'exec' },
      ],
    },
  };
  const { stacks } = blocksFromGraph(script, { getDef: flowDef, profile: 'flow' });
  const blocks = [];
  walkBlocks(stacks, (block) => blocks.push(block));
  const branchBlock = blocks.find((block) => block.type === 'branch');
  assert.equal(branchBlock.inputs.condition.kind, 'block');
  assert.equal(branchBlock.inputs.condition.block.type, 'compare');
  assert.equal(branchBlock.inputs.condition.block.inputs.a.value, 'x');

  const rebuilt = graphFromBlocks(stacks, script, { getDef: flowDef, profile: 'flow' });
  const edge = rebuilt.edges.find((item) => item.to.node === 'if' && item.to.pin === 'condition');
  assert.equal(edge?.from.node, 'cmp');
  assert.equal(rebuilt.nodes.find((node) => node.id === 'cmp').config.operator, '==');
});
