# Cascade Flow — visual bot builder overhaul

Persistent progress document. Update the checkbox state and the log at the bottom
after every verified batch so work can resume after a context reset.

Branch: `flow-overhaul`

## Audit snapshot (baseline)

- Editor: `views/editors/flow.ejs` + `public/editors/flow.js` (Express/EJS, no build step).
- Registry: `public/flow/nodes.mjs` (+ `public/flow/blocks-extra.mjs` data-driven `discord.invoke` rows).
- Schema: `public/flow/schema.mjs`; secrets: `public/flow/secrets.mjs`.
- Compiler: `src/flow/compiler.js`; serialized runtime: `src/flow/runtime.js`.
- Routes: `src/workspace.js` (`/api/workspace/docs/:id/flow/compile`, `/flow/export`).
- Collaboration: `src/collab.js` over Yjs; MCP: `src/mcp.js` (`flow_*` tools).
- Tests: `test/flow.test.mjs`, `test/flow-api.test.mjs`, `test/editor-ui.test.mjs`.

Baseline test run (after `npm install`): **113 tests, 111 pass, 2 skipped, 0 fail.**

Baseline node count: **403** (153 core + 250 generated `discord.invoke` blocks),
20 categories.

### Confirmed defects / gaps found in the audit

1. **Runtime/compiler coupling is implicit.** The compiler emits `__flow.op(<operation>)`
   for every non-special node; nothing checks that the operation exists in the
   runtime, so a typo in a node definition compiles and fails only on a live event.
2. **No universal property access.** Every Discord value has to go through a
   dedicated getter; missing getters strand users.
3. **Thin variable model.** Only `script` and `global` scopes; no flow/event-local,
   persistent, per-user or per-guild scopes.
4. **No break/continue, finally, throw, retry, parallel or sequence** control flow.
5. **Exec fan-out silently drops connections** (warning only, first edge wins).
6. **Type system duplicated** in editor and compiler with slightly different rules;
   no conversion suggestions, no port type colours, no required-pin validation.
7. **Duplicate/misleading nodes** (e.g. `message-reply` vs `dcx-message-reply`,
   `member-kick` vs `dcx-member-kick`, `client-sticker-pack-id` which actually fetches packs).
8. **Data nodes have long `switch` bodies duplicated** between runtime and the
   browser simulator, and diverge (e.g. array `map` handling).
9. **No node documentation panel**, no permissions/error metadata, no examples.
10. **Editor has no multi-select/box-select**, no graph search, no variable inspector,
    no fuzzy aliases/favourites/recent nodes, no component preview.
11. **Large graphs render every node and every edge** on each commit; no culling.
12. **MCP can only create a blank script**, not inspect/edit graphs or validate nodes.
13. **Custom functions are JS-body based** (`function-define`) rather than reusable
    typed subgraphs callable from other flows.
14. **Music nodes** assume Shoukaku v2 shapes in several places.

## Work plan

### 1. Foundations
- [x] Persistent checklist (this file)
- [ ] Shared type system module (types, compatibility, conversion suggestions)
- [ ] Registry metadata: aliases, docs, permissions, examples, error cases, required pins
- [ ] Runtime operation catalogue exported from the runtime module
- [ ] Compiler: validate every node operation exists; required pins; exec cycles
- [ ] Compiler: unique identifiers, deterministic output preserved
- [ ] Compiler: exec fan-out (sequence), break/continue, throw, retry, finally, parallel
- [ ] Runtime: shared value/path helpers (get/set/delete/first/format)
- [ ] Runtime: variable scopes (flow, event, global, persistent, user, guild)
- [ ] Runtime: universal property access (+ destructuring)
- [ ] Runtime: custom function registry with typed params and async support

### 2. Node library
- [ ] Bot/client: id, username, avatar, user, uptime, latency, guild count, application id, fetch user/guild/channel, permissions
- [ ] Events: message create/edit/delete, slash, prefix, button, select, modal, member join/leave/update, role create/update/delete, channel create/update/delete, reaction add/remove, voice, guild join/remove, scheduled, error
- [ ] Messages: send, reply, edit, delete, fetch, fetch many, pin/unpin, react/unreact, DM, attachment, typing, message/reaction collectors
- [ ] Users/members: getters, has role, add/remove role, nickname, timeout/remove, kick, ban/unban, permissions
- [ ] Guilds/channels: getters, lists, create/edit/delete, categories, threads/archive, overwrites, invites
- [ ] Interactions: register, command name/args/option, interaction user/member/guild/channel, reply/defer/edit/follow-up/ephemeral/update
- [ ] Logic: if/else, switch, sequence, parallel, wait, return, stop, try/catch/finally, throw, assert, retry, for, while, foreach, break, continue
- [ ] Comparisons: equals, not, gt/lt/gte/lte, AND/OR/NOT/XOR, null/undefined/empty/exists/type
- [ ] Variables: declare/get/set/inc/dec/delete + all scopes
- [ ] Strings: concat/template/split/join/replace/replaceAll/contains/startsWith/endsWith/trim/case/substring/length/regex/conversion
- [ ] Math: add..percentage
- [ ] Arrays: create/get/set/append/remove/insert/find/filter/map/reduce/sort/reverse/shuffle/random/contains/length/slice/merge/unique
- [ ] Objects/JSON: create/get/set/delete/nested/keys/values/entries/merge/clone/parse/stringify/validate
- [ ] Dates: now/format/parse/add/subtract/diff/unix/discord/tz
- [ ] Components: embed, button, string/user/role/channel select, modal, text input, action row, components v2, previews
- [ ] Database: connect/schema/create/find/findMany/update/delete/count/upsert/inc/dec/filter/sort/paginate/exists/query
- [ ] HTTP/AI: verbs/headers/query/body/status/headers/body/encoding/webhooks/chat/structured/stream/history/custom endpoints/secrets/timeouts/retry
- [ ] Music/Lavalink: connect/join/leave/search/load/play/pause/resume/skip/stop/seek/volume/queue add/remove/clear/shuffle/loop/current/metadata/events
- [ ] Remove or de-duplicate misleading nodes

### 3. Editor UX
- [ ] Fuzzy search + aliases, recent + favourites, category tree
- [ ] Drag from output to compatible-node search
- [ ] Multi-select, box selection, copy/cut/paste/duplicate
- [ ] Alignment tools + snap to grid
- [ ] Search within graph, variable inspector, docs panel
- [ ] Component/embed visual preview
- [ ] Port type colours, better labels and connection readability
- [ ] Viewport culling / batched rendering for 1000-node graphs

### 4. Documentation
- [ ] Generate per-node docs from registry (inputs/outputs/types/permissions/examples/errors)
- [ ] In-editor searchable docs panel

### 5. Templates & tests
- [ ] Working templates for ping, slash, welcome, moderation, tickets, reaction roles, economy, leveling, giveaway, music, AI chat, stats, inventory
- [ ] Registry/definition test for every node
- [ ] Compiler syntax test for every node
- [ ] Runtime behaviour tests per category
- [ ] Editor/browser smoke tests
- [ ] Performance test at 100/500/1000 nodes

### 6. Collaboration & MCP
- [ ] Concurrent graph editing preserved; selection/cursor indicators
- [ ] MCP: list/get nodes, read graph, add/configure node, connect ports, create function, validate, compile, test

## Verification log

| Date | Batch | Tests | Notes |
| --- | --- | --- | --- |
| baseline | — | 111 pass / 2 skip | after `npm install` |
