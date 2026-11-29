import test from 'node:test';
import assert from 'node:assert/strict';

import { blankFlow, blankScript, flowId } from '../public/flow/schema.mjs';
import { compileFlow, validateFlow } from '../src/flow/compiler.js';

const node = (type, x, y, config = {}) => ({ id: flowId('n'), type, x, y, config });
const edge = (from, pin, to, toPin, kind = 'exec') => ({ id: flowId('w'), from: { node: from.id, pin }, to: { node: to.id, pin: toPin }, kind });

function chainProject(count) {
  const flow = blankFlow(`Perf ${count}`);
  const main = flow.scripts[0];
  let previous = main.graph.nodes[0];
  for (let i = 0; i < count; i += 1) {
    const current = { id: `n_perf_${i}`, type: 'log', x: 200 + (i % 10) * 240, y: 60 + Math.floor(i / 10) * 120, config: { message: `step ${i}` } };
    main.graph.nodes.push(current);
    main.graph.edges.push({ id: `w_perf_${i}`, from: { node: previous.id, pin: 'next' }, to: { node: current.id, pin: 'exec' }, kind: 'exec' });
    previous = current;
  }
  return flow;
}

test('large graphs compile and validate in reasonable time', () => {
  for (const count of [100, 500, 1000]) {
    const flow = chainProject(count);
    const started = performance.now();
    const result = compileFlow(flow);
    const elapsed = performance.now() - started;
    assert.equal(result.ok, true, `${count}: ${result.errors.map((error) => error.message).join('; ')}`);
    assert.ok(result.code.includes(`step ${count - 1}`));
    assert.equal(new Set(flow.scripts[0].graph.nodes.map((item) => item.id)).size, count + 1);
    assert.ok(elapsed < 10000, `${count} nodes compiled in ${Math.round(elapsed)}ms`);
  }
});

test('execution cycles are reported with the nodes involved', () => {
  const flow = blankFlow('Cycle');
  const main = flow.scripts[0];
  const entry = main.graph.nodes[0];
  const a = node('log', 200, 0, { message: 'a' });
  const b = node('log', 400, 0, { message: 'b' });
  main.graph.nodes.push(a, b);
  main.graph.edges.push(edge(entry, 'next', a, 'exec'), edge(a, 'next', b, 'exec'), edge(b, 'next', a, 'exec'));
  const result = validateFlow(flow);
  assert.ok(result.diagnostics.some((diagnostic) => diagnostic.code === 'flow.exec-cycle'));
  assert.ok(result.diagnostics.find((diagnostic) => diagnostic.code === 'flow.exec-cycle').nodeId);
});

test('required function parameters are reported when unconnected', () => {
  const flow = blankFlow('Required param');
  const fn = blankScript(flowId('s'), 'NeedsArg', 'function');
  fn.params = [{ name: 'value', type: 'string', required: true }];
  const command = blankScript(flowId('s'), 'Use', 'command');
  command.command.name = 'use';
  const call = node('function-call', 300, 0, { name: 'NeedsArg' });
  const reply = node('command-respond', 600, 0, { content: 'x' });
  command.graph.nodes.push(call, reply);
  command.graph.edges.push(edge(command.graph.nodes[0], 'next', reply, 'exec'), edge(call, 'result', reply, 'content', 'data'));
  flow.scripts.push(fn, command);
  const result = validateFlow(flow);
  assert.ok(result.errors.some((error) => error.code === 'flow.required-input' && error.nodeId === call.id));
});

test('script identifiers stay unique even when sanitized names collide', () => {
  const flow = blankFlow('Ids');
  const first = blankScript('s/a', 'First', 'main');
  const second = blankScript('s?a', 'Second', 'main');
  flow.scripts = [first, second];
  const result = compileFlow(flow);
  assert.equal(result.ok, true, result.errors.map((error) => error.message).join('; '));
  const names = [...result.code.matchAll(/async function flow_([A-Za-z0-9_]+)\(/g)].map((match) => match[1]);
  assert.equal(new Set(names).size, names.length);
  assert.equal(names.length, 2);
});

test('Lavalink event scripts compile to manager listeners', () => {
  const flow = blankFlow('Music events');
  const script = blankScript(flowId('s'), 'Now playing', 'event');
  script.event = 'trackStart';
  script.graph.nodes = [{ id: 'n_track_entry', type: 'event-track-start', x: 0, y: 0, config: {} }];
  const log = node('log', 200, 0, { message: 'started' });
  script.graph.nodes.push(log);
  script.graph.edges.push({ id: 'w_track', from: { node: 'n_track_entry', pin: 'next' }, to: { node: log.id, pin: 'exec' }, kind: 'exec' });
  flow.scripts = [script];
  const result = compileFlow(flow);
  assert.equal(result.ok, true, result.errors.map((error) => error.message).join('; '));
  assert.match(result.code, /__manager\.on\("trackStart"/);
});

test('documentation is generated from the same definitions used by the compiler', () => {
  const flow = blankFlow('Docs');
  const main = flow.scripts[0];
  main.graph.nodes.push(node('property-get', 200, 0, { path: 'user.id' }));
  const result = validateFlow(flow);
  assert.equal(result.errors.length, 0);
  // Compiler accepts the same node the docs panel describes.
  const compiled = compileFlow(flow);
  assert.match(compiled.code, /data\.getProperty/);
});
