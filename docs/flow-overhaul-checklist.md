# Cascade Flow — visual bot builder overhaul

Persistent progress document. Branch: `flow-overhaul`.

## Result snapshot

- Registry: **502 definitions**, of which **480 are user-visible** (22 generated
  duplicates are hidden from pickers but remain resolvable for saved graphs).
- Hand-written definitions: **252**; generated `discord.invoke` blocks: 250.
- Categories: 27.
- Automated tests: **134 total, 132 pass, 2 skipped, 0 fail** (`npm test`).
- Browser QA (Chromium, real server): inventory template (10 nodes) opened,
  alias search, library docs, compile, multi-select + align, snap toggle,
  docs/variables inspectors, stepped simulation, graph search — **no page or
  console errors**.
- Large-graph compile benchmark (this machine): 100 / 500 / 1000 nodes compile in roughly
  23ms / 42ms / 94ms (10s ceiling enforced by `test/flow-quality.test.mjs`).

## Audit findings (baseline)

- Editor: `views/editors/flow.ejs` + `public/editors/flow.js` (Express/EJS, no build step).
- Registry: `public/flow/nodes.mjs` plus generated `public/flow/blocks-extra.mjs`.
- Compiler: `src/flow/compiler.js`; serialized runtime: `src/flow/runtime.js`.
- Routes: `src/workspace.js`; collaboration: `src/collab.js`; MCP: `src/mcp.js`.
- Baseline tests: 113 tests, 111 pass, 2 skipped, 0 fail.
- Baseline nodes: 403 (153 core + 250 generated), 20 categories.

Defects confirmed and fixed:

1. Compiler emitted `__flow.op(...)` for any node operation without checking that
   the runtime implemented it. **Fixed:** `RUNTIME_OPERATIONS` is derived from the
   serialized runtime and the compiler rejects missing implementations.
2. No universal property access. **Fixed:** `Get Property (Universal)`.
3. Variables were only `script`/`global`. **Fixed:** flow/event/global/persistent/
   user/guild scopes with live reads (no stale memoisation inside loops).
4. No break/continue/finally/throw/retry/parallel/sequence. **Fixed.**
5. Exec fan-out silently dropped edges. **Fixed:** sequential branches, merges and
   explicit Parallel/Sequence.
6. Type rules duplicated and weaker in the editor. **Fixed:** shared `types.mjs`.
7. Duplicate/misleading nodes. **Fixed:** duplicates hidden; two misleading
   `discord.invoke` blocks hidden.
8. Data-node logic duplicated between runtime and simulator and diverging.
   **Fixed** for mutable reads, arrays, objects, math, strings, dates, logic.
9. No node documentation panel. **Fixed** and generated from the registry.
10. No multi-select, box select, graph search, favours or culling. **Fixed.**
11. MCP could only create blank scripts. **Fixed.**
12. Functions were JS-body nodes only. **Fixed:** Function scripts with typed params.
13. Music nodes assumed old Shoukaku shapes. **Fixed** with v3/v4 defensive access.
14. No cycle detection for execution edges. **Fixed.**
15. Required fields with defaults were reported as missing. **Fixed.**

## Work plan status

### 1. Foundations
- [x] Persistent checklist
- [x] Shared type system module (types, compatibility, conversion suggestions)
- [x] Registry metadata: aliases, docs, permissions, examples, error cases, required pins
- [x] Runtime operation catalogue exported from the runtime module
- [x] Compiler validates every node operation, required pins and exec cycles
- [x] Compiler: unique identifiers per script index, deterministic output preserved
- [x] Compiler: exec fan-out, merge, sequence, parallel, break/continue, throw, retry, finally
- [x] Runtime: shared value/path helpers (get/set/delete/has/sort/format)
- [x] Runtime: variable scopes (flow, event, global, persistent, user, guild)
- [x] Runtime: universal property access (+ optional/dynamic paths, fallback, destructuring)
- [x] Runtime: Function scripts, typed params, async calls, error propagation

### 2. Node library
- [x] Bot/client identity, uptime, latency, counts, application, lookups, permissions
- [x] Events: message, slash, prefix, button, select, modal, member, role, channel,
      reaction, voice, guild join/remove, scheduled, Lavalink track/error, error
- [x] Messages: send, reply, edit, delete, fetch, fetch many, pin/unpin, react/unreact,
      DM, attachment, typing, message and reaction collectors
- [x] Users/members: getters, has-role, add/remove role, nickname, timeout/remove,
      kick, ban/unban, permissions
- [x] Guilds/channels: getters, lists, edit/delete, categories, threads/archive,
      overwrites, invites
- [x] Interactions: register, command name/args, typed option, user/member/guild/channel,
      reply/defer/edit/follow-up/ephemeral/update
- [x] Logic: if/else, switch, sequence, parallel, wait, return, stop, try/catch/finally,
      throw, assert, retry, for, while, foreach, break, continue
- [x] Comparisons: equals/not, gt/lt/gte/lte, AND/OR/NOT/XOR, null/undefined/empty/
      exists/type
- [x] Variables: declare/get/set/inc/dec/delete + all scopes
- [x] Strings: concat/template/split/join/replace/replaceAll/contains/startsWith/
      endsWith/trim/case/substring/length/regex/url encode/decode/conversion
- [x] Math: add, subtract, multiply, divide, modulo, power, sqrt, round, floor,
      ceil, abs, min, max, clamp, random, random int, percentage
- [x] Arrays: create/get/set/append/remove/insert/find/filter/map/reduce/sort/
      reverse/shuffle/random/contains/length/slice/merge/unique
- [x] Objects/JSON: create/get/set/delete/nested/keys/values/entries/merge/clone/
      parse/stringify/validate
- [x] Dates: now/format/parse/add/subtract/diff/unix/discord/start-end/timezone
- [x] Components: embed, button, string/user/role/channel select, modal, text input,
      action row, Components V2, visual previews
- [x] Database: connect/schema designer/create/find/findMany/update/delete/count/
      upsert/increment/decrement/filter/sort/paginate/exists/parameterised query
- [x] HTTP/AI: verbs/headers/query/body/status/headers/body/encoding/webhooks/chat/
      structured/history/custom endpoints/secrets/timeouts/retry
- [x] Music/Lavalink: connect/join/leave/search/load/play/pause/resume/skip/stop/
      seek/volume/queue add/remove/clear/shuffle/loop/current/metadata/events
- [x] Duplicate and misleading nodes hidden from pickers

### 3. Editor UX
- [x] Fuzzy search + aliases, recent + favourites, category tree, docs preview
- [x] Drag from a port to compatible-node search and auto-connect
- [x] Multi-select, box selection, copy/cut/paste/duplicate with internal wires
- [x] Alignment + distribution tools and snap-to-grid
- [x] Search within graph, variable inspector, docs panel
- [x] Component/embed visual preview
- [x] Port type colours, required markers and connection explanations
- [x] Viewport culling and batched rendering for large graphs

### 4. Documentation
- [x] Per-node docs generated from the registry (inputs/outputs/types/permissions/
      intents/examples/errors)
- [x] In-editor searchable docs panel
- [x] `/docs/flow` updated for properties, variables, functions, docs and debugging

### 5. Templates & tests
- [x] Working templates: blank, slash ping, prefix ping, utility, moderation, welcome,
      ticket, poll, reaction roles, giveaway, economy, leveling, logging, community,
      AI assistant, music, server stats, inventory
- [x] Registry/definition test for every node
- [x] Compiler syntax test for every node
- [x] Runtime behaviour tests per category
- [x] Control-flow, function, cycle, required-input and identifier tests
- [x] Performance test at 100/500/1000 nodes
- [x] Browser smoke test executed manually against a real server (see snapshot)
- [ ] Browser smoke test committed to CI (needs a browser binary in CI)

### 6. Collaboration & MCP
- [x] Shared graph state, concurrent patches, remote cursors and selection text
      (selection titles published to the shared presence layer)
- [x] Reconnection, permissions and local undo preserved
- [x] MCP: list/get nodes, read graph, add/update/remove node, connect/disconnect,
      create function, validate, compile, export

## Remaining limitations / external blockers

- Components V2 is emitted as raw JSON and depends on the target discord.js
  version accepting it; there is no builder-level preview of V2 containers.
- AI streaming is not surfaced in the graph; chat requests are non-streaming.
- Subgraph collapse is visual (folders/groups) rather than a compiled nested flow.
- MCP exposes validation, compile and export but not an isolated runtime test.
- Live Discord/Lavalink/OpenAI/Mongo tests require external services and
  credentials; tests use offline contracts.
- Browser QA was run manually because CI has no downloaded Chromium.

## Verification log

| Date | Batch | Tests | Notes |
| --- | --- | --- | --- |
| baseline | — | 111 pass / 2 skip | after `npm install` |
| batch 1 | registry/runtime/compiler | 126 pass / 2 skip | types, 90+ nodes, scopes, property access, control flow |
| batch 2 | editor/docs/templates/MCP | 132 pass / 2 skip | fuzzy picker, multi-select, docs, templates, MCP tools |
| batch 3 | music events, debugging, schema designer | 132 pass / 2 skip | Lavalink events, step/pause simulation, schema UI |
