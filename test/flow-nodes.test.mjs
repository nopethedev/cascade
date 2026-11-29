import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { NODE_LIBRARY, NODE_BY_TYPE, docsFor, searchNodeDefs, nodeAliases } from '../public/flow/nodes.mjs';
import { PORT_TYPES, canConnect, typeOfValue } from '../public/flow/types.mjs';
import { RUNTIME_OPERATIONS, createFlowRuntime } from '../src/flow/runtime.js';
import { compileFlow, validateFlow } from '../src/flow/compiler.js';
import { blankFlow, blankScript, flowId } from '../public/flow/schema.mjs';

const COMPILER_SPECIALS = new Set(['entry', 'branch', 'switch', 'loop', 'try', 'tryEnd', 'data', 'comment', 'group', 'sequence', 'parallel', 'retry', 'break', 'continue', 'stop']);
const COMPILER_OPERATIONS = new Set([
  'logic.reroute', 'logic.branch', 'logic.switch', 'logic.loop', 'logic.while', 'logic.try', 'logic.tryEnd',
  'logic.return', 'logic.sequence', 'logic.parallel', 'logic.retry', 'logic.break', 'logic.continue',
  'logic.stop', 'logic.comment', 'logic.group',
]);

function sampleValue(type) {
  if (type === 'number') return 1;
  if (type === 'boolean') return true;
  if (type === 'json' || type === 'array') return [];
  if (type === 'object') return {};
  if (type === 'color') return '#6366f1';
  return 'value';
}

test('every registered node has a unique, documented and implementable definition', () => {
  const seen = new Set();
  for (const def of NODE_LIBRARY) {
    assert.ok(def.type && typeof def.type === 'string', 'node type');
    assert.ok(!seen.has(def.type), `duplicate node type ${def.type}`);
    seen.add(def.type);
    assert.ok(def.title && def.title.length > 1, `${def.type} title`);
    assert.ok(def.description && def.description.length > 8, `${def.type} needs a meaningful description`);
    assert.ok(def.category, `${def.type} category`);
    assert.match(String(def.color), /^#[0-9a-f]{3,8}$/i, `${def.type} colour`);
    assert.ok(Array.isArray(def.inputs) && Array.isArray(def.outputs), `${def.type} pins`);
    const pinIds = new Set();
    for (const pin of [...def.inputs, ...def.outputs]) {
      assert.ok(pin.id, `${def.type} pin is missing an id`);
      assert.ok(pin.kind === 'exec' || pin.label, `${def.type} pin ${pin.id} is missing a label`);
      assert.ok(!pinIds.has(`${pin.kind}:${pin.id}`) || pin.kind === 'data', `${def.type} duplicate pin ${pin.id}`);
      pinIds.add(`${pin.kind}:${pin.id}`);
      assert.ok(pin.kind === 'exec' || PORT_TYPES[pin.type], `${def.type}.${pin.id} has unknown type ${pin.type}`);
    }
    const keys = new Set();
    for (const field of def.fields || []) {
      assert.ok(field.key && field.label, `${def.type} field`);
      assert.ok(!keys.has(field.key), `${def.type} duplicate field ${field.key}`);
      keys.add(field.key);
      if (field.type === 'select') assert.ok(Array.isArray(field.options) && field.options.length, `${def.type}.${field.key} select options`);
    }
    const implemented = COMPILER_SPECIALS.has(def.special) || COMPILER_OPERATIONS.has(def.operation) || RUNTIME_OPERATIONS.has(def.operation);
    assert.ok(implemented, `${def.type} uses unimplemented operation ${def.operation}`);
    const doc = docsFor(def);
    assert.ok(doc && doc.inputs && doc.outputs, `${def.type} docs`);
    assert.ok(Array.isArray(doc.aliases), `${def.type} docs aliases`);
  }
});

test('connector validation explains incompatible ports and suggests conversions', () => {
  assert.equal(canConnect('string', 'number').ok, true);
  assert.equal(canConnect('exec', 'string').ok, false);
  const verdict = canConnect('Guild', 'Message');
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /cannot feed/i);
  assert.ok(verdict.suggestion.length > 5);
  assert.equal(canConnect('any', 'Message').ok, true);
  assert.equal(canConnect('null', 'array').ok, true);
  assert.equal(canConnect('array', 'object').ok, true);
  assert.equal(canConnect('Channel', 'Thread').ok, true);
  assert.equal(typeOfValue([]), 'array');
  assert.equal(typeOfValue(null), 'null');
});

test('search finds nodes by plain-English aliases', () => {
  const expectations = {
    'bot id': ['bot-property', 'bot-info'],
    'get bot user': ['bot-property', 'bot-info'],
    'send dm': ['message-dm'],
    'nested property': ['property-get'],
    'punctuated': [],
    'add coins': ['db-increment'],
    'loop track': ['music-loop'],
  };
  for (const [query, expected] of Object.entries(expectations)) {
    const results = searchNodeDefs(query, { limit: 20 }).map((def) => def.type);
    for (const type of expected) assert.ok(results.includes(type), `“${query}” should find ${type}, got ${results.slice(0, 5)}`);
  }
  const bot = NODE_BY_TYPE.get('bot-property');
  assert.ok(nodeAliases(bot).some((alias) => alias.includes('bot id')));
});

test('every non-entry node compiles into syntactically valid JavaScript', () => {
  const flow = blankFlow('Every node');
  const main = flow.scripts[0];
  const entry = main.graph.nodes[0];
  const helper = blankScript(flowId('s'), 'Helper', 'module');
  flow.scripts.push(helper);
  let index = 0;
  for (const def of NODE_LIBRARY) {
    if (def.special === 'entry' || def.special === 'comment' || def.special === 'group' || def.special === 'break' || def.special === 'continue') continue;
    const config = {};
    for (const field of def.fields || []) {
      if (field.required && field.default === undefined) config[field.key] = def.type === 'import-script' ? helper.id : sampleValue(field.type);
    }
    const node = { id: `n_every_${index++}`, type: def.type, x: 300 + (index % 8) * 220, y: 80 + Math.floor(index / 8) * 140, config };
    main.graph.nodes.push(node);
    const hasExecInput = (def.inputs || []).some((pin) => pin.kind === 'exec');
    if (hasExecInput) main.graph.edges.push({ id: flowId('w'), from: { node: entry.id, pin: 'next' }, to: { node: node.id, pin: 'exec' }, kind: 'exec' });
  }
  const result = compileFlow(flow);
  assert.equal(result.ok, true, result.errors.map((error) => `${error.code}: ${error.message}`).join('\n'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cascade-flow-nodes-'));
  try {
    const file = path.join(dir, 'bot.js');
    fs.writeFileSync(file, result.code);
    const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(check.status, 0, `generated bot has invalid syntax:\n${check.stderr}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const validation = validateFlow(flow);
  assert.equal(validation.errors.length, 0, validation.errors.map((error) => error.message).join('\n'));
});

test('universal property access handles nesting, optional paths, fallbacks and destructuring', async () => {
  const runtime = createFlowRuntime({ client: {} });
  const object = { user: { id: '42', profile: { name: 'Ada' } }, items: [{ value: 7 }], missing: null };
  assert.equal((await runtime.op({}, 'data.getProperty', { object, path: 'user.profile.name' })).value, 'Ada');
  assert.equal((await runtime.op({}, 'data.getProperty', { object, path: 'user?.profile?.name' })).value, 'Ada');
  const missing = await runtime.op({}, 'data.getProperty', { object, path: 'user.nope', fallback: 'fallback' });
  assert.equal(missing.value, 'fallback');
  assert.equal(missing.found, false);
  assert.equal(missing.isUndefined, false); // fallback was substituted
  const nullValue = await runtime.op({}, 'data.getProperty', { object, path: 'missing' });
  assert.equal(nullValue.isNull, true);
  assert.equal(nullValue.found, true);
  assert.equal((await runtime.op({}, 'data.getProperty', { object, path: 'items[0].value' })).value, 7);
  const dynamic = await runtime.op({}, 'data.getProperty', { object, path: 'items[{index}].value', index: 0 });
  assert.equal(dynamic.value, 7);
  const destructured = await runtime.op({}, 'data.getProperty', { object, destructure: ['user.id', 'user.profile.name'] });
  assert.deepEqual(destructured.destructured, { id: '42', name: 'Ada' });
});

test('logic, string, math, array, object and date operations behave', async () => {
  const runtime = createFlowRuntime({ client: {} });
  assert.equal((await runtime.op({}, 'logic.op', { operator: 'and', a: true, b: 1 })).value, true);
  assert.equal((await runtime.op({}, 'logic.op', { operator: 'xor', a: true, b: true })).value, false);
  assert.equal((await runtime.op({}, 'logic.op', { operator: 'isNull', a: null })).value, true);
  assert.equal((await runtime.op({}, 'logic.op', { operator: 'isUndefined', a: undefined })).value, true);
  assert.equal((await runtime.op({}, 'logic.op', { operator: 'isEmpty', a: [] })).value, true);
  assert.equal((await runtime.op({}, 'logic.op', { operator: 'typeEquals', a: [], compareType: 'array' })).value, true);

  assert.equal((await runtime.op({}, 'data.stringOp', { operation: 'replace', input: 'a-b-c', a: '-', b: '+' })).value, 'a+b-c');
  assert.equal((await runtime.op({}, 'data.stringOp', { operation: 'replaceAll', input: 'a-b-c', a: '-', b: '+' })).value, 'a+b+c');
  assert.equal((await runtime.op({}, 'data.stringOp', { operation: 'substring', input: 'cascade', a: 0, b: 3 })).value, 'cas');
  assert.deepEqual((await runtime.op({}, 'data.stringOp', { operation: 'split', input: 'a,b', a: ',' })).value, ['a', 'b']);
  assert.equal((await runtime.op({}, 'data.stringOp', { operation: 'regexMatch', input: 'a1b2', a: '\\d' })).value[0], '1');

  assert.equal((await runtime.op({}, 'data.math', { operation: 'sqrt', a: 81 })).value, 9);
  assert.equal((await runtime.op({}, 'data.math', { operation: 'clamp', a: 15, b: 0, c: 10 })).value, 10);
  assert.equal((await runtime.op({}, 'data.math', { operation: 'round', a: 3.14159, c: 2 })).value, 3.14);
  assert.equal((await runtime.op({}, 'data.math', { operation: 'percentage', a: 25, b: 200 })).value, 12.5);

  const list = [{ n: 3 }, { n: 1 }, { n: 2 }];
  assert.deepEqual((await runtime.op({}, 'data.arrayOp', { operation: 'map', input: list, path: 'n' })).value, [3, 1, 2]);
  assert.deepEqual((await runtime.op({}, 'data.arrayOp', { operation: 'sort', input: [3, 1, 2] })).value, [1, 2, 3]);
  assert.deepEqual((await runtime.op({}, 'data.arrayOp', { operation: 'unique', input: [1, 1, 2] })).value, [1, 2]);
  assert.equal((await runtime.op({}, 'data.arrayOp', { operation: 'reduce', input: [1, 2, 3] })).value, 6);
  assert.equal((await runtime.op({}, 'data.arrayOp', { operation: 'contains', input: [1, 2], argument: 2 })).value, true);
  assert.equal((await runtime.op({}, 'data.arrayOp', { operation: 'random', input: [9] })).value, 9);

  const object = { a: 1, b: { c: 2 } };
  assert.equal((await runtime.op({}, 'data.objectOp', { operation: 'get', input: object, path: 'b.c' })).value, 2);
  assert.deepEqual((await runtime.op({}, 'data.objectOp', { operation: 'keys', input: object })).value, ['a', 'b']);
  assert.deepEqual((await runtime.op({}, 'data.objectOp', { operation: 'merge', input: object, merge: { d: 4 } })).value, { a: 1, b: { c: 2 }, d: 4 });
  assert.deepEqual((await runtime.op({}, 'data.setProperty', { object, path: 'b.d', value: 3 })).object, { a: 1, b: { c: 2, d: 3 } });
  assert.equal((await runtime.op({}, 'data.deleteProperty', { object, path: 'a' })).deleted, true);

  const timestamp = (await runtime.op({}, 'data.date', { operation: 'unix', input: '2024-01-01T00:00:00.000Z' })).value;
  assert.equal(timestamp, 1704067200);
  const discord = (await runtime.op({}, 'data.date', { operation: 'discord', input: '2024-01-01T00:00:00.000Z', format: 'R' })).value;
  assert.equal(discord, '<t:1704067200:R>');
  const plusHour = await runtime.op({}, 'data.date', { operation: 'add', input: '2024-01-01T00:00:00.000Z', amount: 1, unit: 'hours' });
  assert.match(plusHour.value, /01:00:00/);
});

test('variable scopes are isolated and persistent scopes use the database', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cascade-flow-vars-'));
  try {
    const runtime = createFlowRuntime({
      client: {},
      project: { database: { backend: 'json', jsonPath: path.join(dir, 'vars.json') } },
    });
    const a = { scriptId: 's1', user: { id: 'u1' }, guild: { id: 'g1' } };
    const b = { scriptId: 's2', user: { id: 'u1' }, guild: { id: 'g1' } };
    await runtime.op(a, 'data.varSet', { name: 'local', scope: 'flow', value: 1 });
    assert.equal((await runtime.op(a, 'data.varGet', { name: 'local', scope: 'flow' })).value, 1);
    assert.equal((await runtime.op(b, 'data.varGet', { name: 'local', scope: 'flow' })).value, undefined);
    await runtime.op(a, 'data.varSet', { name: 'shared', scope: 'global', value: 'x' });
    assert.equal((await runtime.op(b, 'data.varGet', { name: 'shared', scope: 'global' })).value, 'x');
    await runtime.op(a, 'data.varInc', { name: 'coins', scope: 'persistent', amount: 5 });
    await runtime.op(b, 'data.varInc', { name: 'coins', scope: 'persistent', amount: 2 });
    assert.equal((await runtime.op(b, 'data.varGet', { name: 'coins', scope: 'persistent' })).value, 7);
    await runtime.op(a, 'data.varSet', { name: 'xp', scope: 'user', value: 10 });
    assert.equal((await runtime.op(b, 'data.varGet', { name: 'xp', scope: 'user' })).value, 10);
    assert.equal((await runtime.op(b, 'data.varGet', { name: 'xp', scope: 'guild' })).value, undefined);
    assert.equal((await runtime.op(a, 'data.varDelete', { name: 'local', scope: 'flow' })).deleted, true);
    await runtime.op(a, 'data.varSet', { name: 'legacy', scope: 'script', value: 4 });
    assert.equal((await runtime.op({ scriptId: 's1' }, 'data.varGet', { name: 'legacy', scope: 'script' })).value, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('database helpers filter, sort, paginate, upsert, count and increment', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cascade-flow-db2-'));
  try {
    const runtime = createFlowRuntime({ client: {}, project: { database: { backend: 'json', jsonPath: path.join(dir, 'db.json') } } });
    for (const [key, coins] of [['a', 5], ['b', 20], ['c', 10]]) {
      await runtime.op({}, 'db.set', { collection: 'users', key, value: { name: key, coins } });
    }
    const found = await runtime.op({}, 'db.find', { collection: 'users', sort: 'coins:desc', limit: 2, skip: 0 });
    assert.equal(found.total, 3);
    assert.deepEqual(found.rows.map((row) => row.name), ['b', 'c']);
    assert.equal((await runtime.op({}, 'db.count', { collection: 'users', filter: { coins: 10 } })).count, 1);
    assert.equal((await runtime.op({}, 'db.exists', { collection: 'users', key: 'a' })).exists, true);
    assert.equal((await runtime.op({}, 'db.update', { collection: 'users', key: 'a', patch: { coins: 7 } })).value.coins, 7);
    assert.equal((await runtime.op({}, 'db.inc', { collection: 'users', key: 'a', field: 'coins', amount: 3 })).value, 10);
    assert.equal((await runtime.op({}, 'db.inc', { collection: 'users', key: 'a', field: 'coins', amount: -1 })).value, 9);
    const schema = await runtime.op({}, 'db.schemaInfo', { name: 'users', columns: [{ name: 'id', type: 'string', primary: true }, { name: 'coins', type: 'number' }] });
    assert.match(schema.ddl, /CREATE TABLE IF NOT EXISTS users/);
    assert.match(schema.ddl, /id TEXT PRIMARY KEY/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bot and interaction property nodes return documented values', async () => {
  const client = {
    user: { id: 'bot-id', username: 'cascade', displayAvatarURL: () => 'https://cdn/avatar.png' },
    uptime: 1234, ws: { ping: 42 }, guilds: { cache: new Map([['1', {}]]) },
    application: { id: 'app-id', name: 'Cascade' },
  };
  const runtime = createFlowRuntime({ client });
  const info = await runtime.op({}, 'bot.info', {});
  assert.equal(info.id, 'bot-id');
  assert.equal(info.guildCount, 1);
  assert.equal(info.latency, 42);
  assert.equal(info.applicationId, 'app-id');
  const username = await runtime.op({}, 'bot.property', { property: 'username' });
  assert.equal(username.value, 'cascade');
  const user = { id: 'u1', username: 'ada', displayName: 'Ada', bot: false, createdAt: new Date('2020-01-01') };
  const got = await runtime.op({}, 'discord.user.get', { user, property: 'displayName' });
  assert.equal(got.value, 'Ada');
  assert.equal((await runtime.op({}, 'discord.user.get', { user, property: 'isBot' })).value, false);
  const interaction = { commandName: 'ping', customId: 'btn', user };
  assert.equal((await runtime.op({}, 'discord.interaction.get', { interaction, property: 'commandName' })).value, 'ping');
});

test('component builders produce real discord.js-shaped objects', async () => {
  class ActionRowBuilder { constructor() { this.components = []; } addComponents(...items) { this.components.push(...items); return this; } }
  class ButtonBuilder {
    setCustomId(v) { this.customId = v; return this; } setLabel(v) { this.label = v; return this; }
    setStyle(v) { this.style = v; return this; } setDisabled(v) { this.disabled = v; return this; } setEmoji(v) { this.emoji = v; return this; }
  }
  class TextInputBuilder {
    setCustomId(v) { this.customId = v; return this; } setLabel(v) { this.label = v; return this; }
    setStyle(v) { this.style = v; return this; } setRequired(v) { this.required = v; return this; }
    setPlaceholder(v) { this.placeholder = v; return this; } setValue(v) { this.value = v; return this; }
    setMinLength(v) { this.min = v; return this; } setMaxLength(v) { this.max = v; return this; }
  }
  class ModalBuilder {
    setCustomId(v) { this.customId = v; return this; } setTitle(v) { this.title = v; return this; }
    addComponents(...items) { this.components = items; return this; }
  }
  class StringSelectMenuBuilder {
    setCustomId(v) { this.customId = v; return this; } setPlaceholder(v) { this.placeholder = v; return this; }
    setMinValues(v) { this.min = v; return this; } setMaxValues(v) { this.max = v; return this; }
    addOptions(v) { this.options = v; return this; }
  }
  const deps = {
    ActionRowBuilder, ButtonBuilder, TextInputBuilder, ModalBuilder, StringSelectMenuBuilder,
    UserSelectMenuBuilder: StringSelectMenuBuilder, RoleSelectMenuBuilder: StringSelectMenuBuilder,
    ChannelSelectMenuBuilder: StringSelectMenuBuilder, MentionableSelectMenuBuilder: StringSelectMenuBuilder,
    ButtonStyle: { Primary: 1, Secondary: 2, Success: 3, Danger: 4, Link: 5 },
    TextInputStyle: { Short: 1, Paragraph: 2 },
  };
  const runtime = createFlowRuntime({ client: {}, deps });
  const button = (await runtime.op({}, 'component.button', { label: 'Go', customId: 'go', style: 'Success' })).component;
  assert.equal(button.label, 'Go');
  assert.equal(button.style, 3);
  const input = (await runtime.op({}, 'component.textInput', { label: 'Name', customId: 'name' })).component;
  assert.equal(input.label, 'Name');
  assert.equal(input.required, true);
  const row = (await runtime.op({}, 'component.row', { components: [button] })).row;
  assert.equal(row.constructor.name, 'ActionRowBuilder');
  assert.equal(row.components.length, 1);
  const v2 = (await runtime.op({}, 'component.v2', { kind: 'text-display', content: 'Hello' })).component;
  assert.deepEqual(v2, { type: 10, content: 'Hello' });
});
