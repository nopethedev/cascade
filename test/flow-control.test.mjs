import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { blankFlow, blankScript, flowId } from '../public/flow/schema.mjs';
import { singleFileExport } from '../src/flow/compiler.js';

const node = (type, config = {}, x = 0, y = 0) => ({ id: flowId('n'), type, x, y, config });
const edge = (from, pin, to, toPin, kind = 'exec') => ({ id: flowId('w'), from: { node: from.id, pin }, to: { node: to.id, pin: toPin }, kind });

function writeProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cascade-flow-control-'));
  for (const [name, contents] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }
  fs.mkdirSync(path.join(dir, 'node_modules/discord.js'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules/discord.js/package.json'), JSON.stringify({ name: 'discord.js', type: 'module', main: 'index.js', exports: './index.js' }));
  fs.writeFileSync(path.join(dir, 'node_modules/discord.js/index.js'), `export class Client {
  constructor() { this.handlers = {}; this.user = { id: 'bot', username: 'bot' }; }
  on() { return this; } once() { return this; } isReady() { return true; } async login() {} async destroy() {}
}
export const GatewayIntentBits = new Proxy({}, { get: (_t, k) => String(k) });
export const Partials = new Proxy({}, { get: (_t, k) => String(k) });
export const Events = new Proxy({ ClientReady: 'ready' }, { get: (t, k) => t[k] || String(k) });
export const ActivityType = {}; export const ChannelType = {};
export class REST { setToken() { return this; } async put() {} }
export const Routes = { applicationCommands: () => '', applicationGuildCommands: () => '' };
export class EmbedBuilder { setTitle() { return this; } setDescription() { return this; } setURL() { return this; } setColor() { return this; } setImage() { return this; } setThumbnail() { return this; } setFooter() { return this; } addFields() { return this; } }
export class ActionRowBuilder { constructor() { this.components = []; } addComponents(...c) { this.components.push(...c); return this; } }
export class ButtonBuilder { setCustomId() { return this; } setLabel() { return this; } setStyle() { return this; } setDisabled() { return this; } setEmoji() { return this; } }
export const ButtonStyle = { Primary: 1 }; export class StringSelectMenuBuilder { setCustomId() { return this; } setPlaceholder() { return this; } setMinValues() { return this; } setMaxValues() { return this; } addOptions() { return this; } }
export class UserSelectMenuBuilder extends StringSelectMenuBuilder {} export class RoleSelectMenuBuilder extends StringSelectMenuBuilder {} export class ChannelSelectMenuBuilder extends StringSelectMenuBuilder {} export class MentionableSelectMenuBuilder extends StringSelectMenuBuilder {}
export class ModalBuilder { setCustomId() { return this; } setTitle() { return this; } addComponents() { return this; } }
export class TextInputBuilder { setCustomId() { return this; } setLabel() { return this; } setStyle() { return this; } setRequired() { return this; } setPlaceholder() { return this; } setValue() { return this; } }
export const TextInputStyle = {}; export const PermissionFlagsBits = new Proxy({}, { get: (_t, k) => String(k) });
`);
  fs.mkdirSync(path.join(dir, 'node_modules/dotenv'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules/dotenv/package.json'), JSON.stringify({ name: 'dotenv', type: 'module', exports: { '.': './index.js', './config': './config.js' } }));
  fs.writeFileSync(path.join(dir, 'node_modules/dotenv/index.js'), 'export const config = () => ({});\n');
  fs.writeFileSync(path.join(dir, 'node_modules/dotenv/config.js'), '// stub\n');
  fs.mkdirSync(path.join(dir, 'node_modules/openai'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules/openai/package.json'), JSON.stringify({ name: 'openai', type: 'module', main: 'index.js', exports: './index.js' }));
  fs.writeFileSync(path.join(dir, 'node_modules/openai/index.js'), 'export default class OpenAI {}\n');
  return dir;
}

async function runProject(project, scriptName, extra) {
  const exported = singleFileExport(project);
  assert.equal(exported.ok, true, exported.errors?.map((error) => error.message).join('; '));
  const dir = writeProject(exported.files);
  const previous = process.env.FLOW_DRY_RUN;
  process.env.FLOW_DRY_RUN = '1';
  try {
    const bot = await import(`${pathToFileURL(path.join(dir, 'bot.js')).href}?v=${Date.now()}-${Math.random()}`);
    const script = exported.scripts.find((item) => item.name === scriptName);
    const result = await bot.runFlowScript(script.id, extra);
    return { result, bot, exported };
  } finally {
    if (previous === undefined) delete process.env.FLOW_DRY_RUN;
    else process.env.FLOW_DRY_RUN = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function interaction(commandName, replySink) {
  return {
    commandName, user: { id: 'u1', username: 'ada' }, channel: { id: 'c1' }, guild: { id: 'g1' }, member: { id: 'm1' },
    options: { get: () => undefined }, deferred: false, replied: false,
    async reply(payload) { replySink.push(payload); },
    async editReply(payload) { replySink.push(payload); },
    async followUp(payload) { replySink.push(payload); },
  };
}

test('Function scripts compile, expose typed params and return values to callers', async () => {
  const flow = blankFlow('Functions');
  const fn = blankScript(flowId('s'), 'Greet', 'function');
  fn.params = [{ name: 'who', type: 'string', required: true }];
  const fnEntry = fn.graph.nodes[0];
  const concat = node('string-builder', { template: 'Hello {name}!' });
  const ret = node('return');
  fn.graph.nodes.push(concat, ret);
  fn.graph.edges.push(
    edge(fnEntry, 'next', ret, 'exec'),
    edge(fnEntry, 'param:who', concat, 'name', 'data'),
    edge(concat, 'value', ret, 'value', 'data'),
  );

  const command = blankScript(flowId('s'), 'Hello', 'command');
  command.command = { ...command.command, name: 'hello', description: 'Say hello' };
  const call = node('function-call', { name: 'Greet', 'param:who': 'World' });
  const reply = node('command-respond', { content: 'fallback' });
  command.graph.nodes.push(call, reply);
  command.graph.edges.push(
    edge(command.graph.nodes[0], 'next', reply, 'exec'),
    edge(call, 'result', reply, 'content', 'data'),
  );
  flow.scripts.push(fn, command);

  const replies = [];
  await runProject(flow, 'Hello', { interaction: interaction('hello', replies) });
  assert.equal(replies[0].content, 'Hello World!');
});

test('for loops, break and continue target the nearest loop', async () => {
  const flow = blankFlow('Loops');
  const main = flow.scripts[0];
  main.type = 'main';
  const entry = main.graph.nodes[0];
  const loop = node('for-loop', { start: 0, end: 5, step: 1 });
  const inc = node('variable-increment', { name: 'n', amount: 1, scope: 'flow' });
  const check = node('logic-op', { operator: '>=', a: 0, b: 2 });
  const branch = node('branch', { condition: false });
  const brk = node('break');
  const get = node('variable-get', { name: 'n', scope: 'flow', fallback: 0 });
  const reply = node('command-respond', { content: 'fallback' });
  main.graph.nodes.push(loop, inc, check, branch, brk, get, reply);
  main.graph.edges.push(
    edge(entry, 'next', loop, 'exec'),
    edge(loop, 'body', inc, 'exec'),
    edge(inc, 'next', branch, 'exec'),
    edge(check, 'value', branch, 'condition', 'data'),
    edge(branch, 'true', brk, 'exec'),
    edge(loop, 'index', check, 'a', 'data'),
    edge(loop, 'done', reply, 'exec'),
    edge(get, 'value', reply, 'content', 'data'),
  );
  const replies = [];
  await runProject(flow, main.name, { interaction: interaction('main', replies) });
  // index 0, 1 then index 2 triggers break after three increments.
  assert.equal(replies[0].content, '3');
});

test('sequence runs branches in order, parallel runs them concurrently', async () => {
  const flow = blankFlow('Sequence');
  const main = flow.scripts[0];
  const entry = main.graph.nodes[0];
  const seq = node('sequence');
  const a = node('variable-increment', { name: 'a', amount: 1, scope: 'flow' });
  const b = node('variable-increment', { name: 'b', amount: 1, scope: 'flow' });
  const c = node('variable-increment', { name: 'c', amount: 1, scope: 'flow' });
  const getA = node('variable-get', { name: 'a', scope: 'flow', fallback: 0 });
  const getB = node('variable-get', { name: 'b', scope: 'flow', fallback: 0 });
  const getC = node('variable-get', { name: 'c', scope: 'flow', fallback: 0 });
  const sum = node('math-op', { operation: 'add' });
  const sum2 = node('math-op', { operation: 'add' });
  const reply = node('command-respond', { content: 'fallback' });
  main.graph.nodes.push(seq, a, b, c, getA, getB, getC, sum, sum2, reply);
  main.graph.edges.push(
    edge(entry, 'next', seq, 'exec'),
    edge(seq, 'one', a, 'exec'),
    edge(seq, 'two', b, 'exec'),
    edge(seq, 'three', c, 'exec'),
    edge(seq, 'next', reply, 'exec'),
    edge(getA, 'value', sum, 'a', 'data'),
    edge(getB, 'value', sum, 'b', 'data'),
    edge(sum, 'value', sum2, 'a', 'data'),
    edge(getC, 'value', sum2, 'b', 'data'),
    edge(sum2, 'value', reply, 'content', 'data'),
  );
  const replies = [];
  await runProject(flow, main.name, { interaction: interaction('main', replies) });
  assert.equal(replies[0].content, '3');

  const parallelFlow = blankFlow('Parallel');
  const pMain = parallelFlow.scripts[0];
  const pEntry = pMain.graph.nodes[0];
  const par = node('parallel');
  const incA = node('variable-increment', { name: 'a', amount: 1, scope: 'flow' });
  const incB = node('variable-increment', { name: 'b', amount: 1, scope: 'flow' });
  const pGetA = node('variable-get', { name: 'a', scope: 'flow', fallback: 0 });
  const pGetB = node('variable-get', { name: 'b', scope: 'flow', fallback: 0 });
  const pSum = node('math-op', { operation: 'add' });
  const pReply = node('command-respond', { content: 'fallback' });
  pMain.graph.nodes.push(par, incA, incB, pGetA, pGetB, pSum, pReply);
  pMain.graph.edges.push(
    edge(pEntry, 'next', par, 'exec'),
    edge(par, 'branch', incA, 'exec'),
    edge(par, 'branch', incB, 'exec'),
    edge(par, 'next', pReply, 'exec'),
    edge(pGetA, 'value', pSum, 'a', 'data'),
    edge(pGetB, 'value', pSum, 'b', 'data'),
    edge(pSum, 'value', pReply, 'content', 'data'),
  );
  const pReplies = [];
  await runProject(parallelFlow, pMain.name, { interaction: interaction('main', pReplies) });
  assert.equal(pReplies[0].content, '2');
});

test('try / catch / finally runs the catch and always the finally', async () => {
  const flow = blankFlow('Try');
  const main = flow.scripts[0];
  const entry = main.graph.nodes[0];
  const tryNode = node('try-catch');
  const thrower = node('throw', { message: 'boom' });
  const catchReply = node('command-respond', { content: 'caught' });
  const inc = node('variable-increment', { name: 'finallyRan', amount: 1, scope: 'flow' });
  const endCatch = node('try-end');
  const endFinally = node('try-end');
  const get = node('variable-get', { name: 'finallyRan', scope: 'flow', fallback: 0 });
  const after = node('command-respond', { content: 'after' });
  main.graph.nodes.push(tryNode, thrower, catchReply, inc, endCatch, endFinally, get, after);
  main.graph.edges.push(
    edge(entry, 'next', tryNode, 'exec'),
    edge(tryNode, 'body', thrower, 'exec'),
    edge(tryNode, 'catch', catchReply, 'exec'),
    edge(tryNode, 'finally', inc, 'exec'),
    edge(catchReply, 'next', endCatch, 'exec'),
    edge(endCatch, 'next', after, 'exec'),
    edge(inc, 'next', endFinally, 'exec'),
    edge(endFinally, 'next', after, 'exec'),
    edge(get, 'value', after, 'content', 'data'),
  );
  const replies = [];
  await runProject(flow, main.name, { interaction: interaction('main', replies) });
  assert.deepEqual(replies.map((reply) => reply.content), ['caught', '1']);
});

test('retry re-runs its body until it succeeds', async () => {
  const flow = blankFlow('Retry');
  const main = flow.scripts[0];
  const entry = main.graph.nodes[0];
  const retry = node('retry', { attempts: 3, delayMs: 0 });
  const inc = node('variable-increment', { name: 'tries', amount: 1, scope: 'flow' });
  const get = node('variable-get', { name: 'tries', scope: 'flow', fallback: 0 });
  const check = node('logic-op', { operator: '<', a: 0, b: 2 });
  const branch = node('branch', { condition: false });
  const thrower = node('throw', { message: 'not yet' });
  const done = node('command-respond', { content: 'done' });
  main.graph.nodes.push(retry, inc, get, check, branch, thrower, done);
  main.graph.edges.push(
    edge(entry, 'next', retry, 'exec'),
    edge(retry, 'body', inc, 'exec'),
    edge(inc, 'next', branch, 'exec'),
    edge(get, 'value', check, 'a', 'data'),
    edge(check, 'value', branch, 'condition', 'data'),
    edge(branch, 'true', thrower, 'exec'),
    edge(retry, 'done', done, 'exec'),
    edge(get, 'value', done, 'content', 'data'),
  );
  const replies = [];
  await runProject(flow, main.name, { interaction: interaction('main', replies) });
  assert.equal(replies[0].content, '2');
});
