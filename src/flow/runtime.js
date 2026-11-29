/* Runtime embedded in exported bots. This function is serialized by the
   compiler, so it must not close over imports or module scope. discord.js
   classes arrive through `deps`; Node built-ins and optional SDKs are loaded
   lazily inside operations. */
export function createFlowRuntime({ client, project = {}, deps = {} }) {
  const variables = new Map();
  const globals = Object.create(null);
  const functions = Object.create(null);
  const cooldowns = new Map();
  const caches = new Map();
  const aiMemory = new Map();
  const db = { ready: false, backend: null, connection: null, store: null, queue: Promise.resolve() };
  const music = { manager: null, players: new Map() };

  const str = (v, fallback = '') => (v === null || v === undefined ? fallback : String(v));
  const num = (v, fallback = 0) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  const bool = (v, fallback = false) => (v === undefined || v === null ? fallback : !!v);
  const arr = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]);
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, num(ms))));
  const channelOf = (ctx, value) => {
    const target = value || ctx?.channel;
    if (!target) return null;
    if (typeof target === 'string') return client?.channels?.cache?.get(target) || null;
    return target;
  };
  const guildOf = (ctx, value) => value || ctx?.guild || ctx?.interaction?.guild || ctx?.message?.guild || null;

  /* --------------------------------------------------------- value helpers */
  const eventVariables = new Map();
  const scriptVariables = new Map();
  const persistentBackend = () => db;

  function jsType(value) {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (Array.isArray(value)) return 'array';
    if (value instanceof Date) return 'date';
    if (typeof value === 'object' && value?.constructor && value.constructor.name !== 'Object') return value.constructor.name;
    return typeof value;
  }

  function pathTokens(path, values = {}) {
    const text = str(path)
      .replace(/\?\./g, '.')
      .replace(/\{\{?\s*([\w.$-]+)\s*\}?\}/g, (_, key) => {
        const resolved = key.split('.').reduce((value, part) => (value == null ? value : value[part]), values);
        return resolved === undefined || resolved === null ? '' : String(resolved);
      })
      .replace(/^\./, '');
    const tokens = [];
    const regex = /([^.[\]]+)|\[(\d+)\]|\["([^"]+)"\]|\['([^']+)'\]/g;
    let match;
    while ((match = regex.exec(text))) tokens.push(match[1] ?? match[2] ?? match[3] ?? match[4]);
    return tokens;
  }

  function getPath(object, path, values = {}) {
    if (!path) return object;
    let current = object;
    for (const token of pathTokens(path, values)) {
      if (current === undefined || current === null) return undefined;
      const method = /^(.*)\(\)$/.exec(token);
      if (method) {
        const fn = current[method[1]];
        if (typeof fn !== 'function') return undefined;
        current = fn.call(current);
        continue;
      }
      current = current[token];
    }
    return current;
  }

  function hasPath(object, path, values = {}) {
    if (!path) return object !== undefined;
    let current = object;
    for (const token of pathTokens(path, values)) {
      if (current === undefined || current === null) return false;
      const key = token.replace(/\(\)$/, '');
      if (!(key in Object(current))) return false;
      const method = /^(.*)\(\)$/.exec(token);
      current = method && typeof current[method[1]] === 'function' ? current[method[1]]() : current[key];
    }
    return true;
  }

  function setPath(object, path, value, create = true) {
    const tokens = pathTokens(path);
    if (!tokens.length) return object;
    let current = object;
    for (let i = 0; i < tokens.length - 1; i += 1) {
      const key = tokens[i];
      if (!current[key] || typeof current[key] !== 'object') {
        if (!create) return object;
        current[key] = /^\d+$/.test(tokens[i + 1]) ? [] : {};
      }
      current = current[key];
    }
    current[tokens[tokens.length - 1]] = value;
    return object;
  }

  function deletePath(object, path) {
    const tokens = pathTokens(path);
    if (!tokens.length) return false;
    let current = object;
    for (let i = 0; i < tokens.length - 1; i += 1) {
      if (current == null) return false;
      current = current[tokens[i]];
    }
    if (current == null) return false;
    const last = tokens[tokens.length - 1];
    const existed = last in Object(current);
    if (Array.isArray(current) && /^\d+$/.test(last)) current.splice(Number(last), 1);
    else delete current[last];
    return existed;
  }

  function scopedId(ctx, scope) {
    if (scope === 'user') return str(ctx?.user?.id || ctx?.author?.id || ctx?.interaction?.user?.id || ctx?.message?.author?.id || 'anonymous');
    if (scope === 'guild') return str(ctx?.guild?.id || ctx?.interaction?.guild?.id || ctx?.message?.guild?.id || 'direct');
    return 'global';
  }

  function memoryScope(ctx, scope) {
    if (scope === 'global') return globals;
    if (scope === 'script') {
      // Legacy saved projects used a script-wide scope. Keep that lifetime so
      // counters survive between invocations instead of silently resetting.
      const key = str(ctx?.scriptId || 'flow');
      let store = scriptVariables.get(key);
      if (!store) { store = Object.create(null); scriptVariables.set(key, store); }
      return store;
    }
    if (scope === 'event') {
      const key = str(ctx?.eventId || ctx?.scriptId || 'event');
      let store = eventVariables.get(key);
      if (!store) {
        store = Object.create(null);
        eventVariables.set(key, store);
        if (eventVariables.size > 500) eventVariables.delete(eventVariables.keys().next().value);
      }
      return store;
    }
    if (!ctx.__flowVars) ctx.__flowVars = Object.create(null);
    return ctx.__flowVars;
  }

  function needsDatabase(scope) {
    return scope === 'persistent' || scope === 'user' || scope === 'guild';
  }

  async function variableGet(ctx, name, scope, fallback) {
    if (needsDatabase(scope)) {
      const key = `${scope}:${scopedId(ctx, scope)}:${str(name)}`;
      const value = await dbGet('flow_variables', key);
      return value === undefined ? fallback : value;
    }
    const store = memoryScope(ctx, scope);
    return store[str(name)] === undefined ? fallback : store[str(name)];
  }

  async function variableSet(ctx, name, scope, value) {
    if (needsDatabase(scope)) {
      await dbSet('flow_variables', `${scope}:${scopedId(ctx, scope)}:${str(name)}`, value);
      return value;
    }
    memoryScope(ctx, scope)[str(name)] = value;
    return value;
  }

  async function variableDelete(ctx, name, scope) {
    if (needsDatabase(scope)) return dbDelete('flow_variables', `${scope}:${scopedId(ctx, scope)}:${str(name)}`);
    const store = memoryScope(ctx, scope);
    const existed = str(name) in store;
    delete store[str(name)];
    return existed;
  }

  function formatDate(value, format, timezone) {
    const date = value instanceof Date ? value : new Date(value ?? Date.now());
    if (Number.isNaN(date.getTime())) return null;
    const zone = timezone ? { timeZone: timezone } : {};
    const style = str(format || 'iso');
    if (style === 'unix' || /^[RfFdDtT]$/.test(style)) return `<t:${Math.floor(date.getTime() / 1000)}:${style === 'unix' ? 'R' : style}>`;
    if (style === 'date') return new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', ...zone }).format(date);
    if (style === 'time') return new Intl.DateTimeFormat('en-GB', { timeStyle: 'medium', ...zone }).format(date);
    if (style === 'datetime') return new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', ...zone }).format(date);
    if (style === 'relative') {
      const diff = date.getTime() - Date.now();
      const units = [['year', 31536000000], ['month', 2592000000], ['day', 86400000], ['hour', 3600000], ['minute', 60000], ['second', 1000]];
      const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
      for (const [unit, ms] of units) if (Math.abs(diff) >= ms || unit === 'second') return rtf.format(Math.round(diff / ms), unit);
    }
    return date.toISOString();
  }

  function addTime(date, amount, unit) {
    const copy = new Date(date.getTime());
    const n = num(amount);
    if (unit === 'seconds') copy.setSeconds(copy.getSeconds() + n);
    else if (unit === 'minutes') copy.setMinutes(copy.getMinutes() + n);
    else if (unit === 'hours') copy.setHours(copy.getHours() + n);
    else if (unit === 'days') copy.setDate(copy.getDate() + n);
    else if (unit === 'weeks') copy.setDate(copy.getDate() + n * 7);
    else if (unit === 'months') copy.setMonth(copy.getMonth() + n);
    else if (unit === 'years') copy.setFullYear(copy.getFullYear() + n);
    return copy;
  }

  function sortRows(rows, sort) {
    const spec = str(sort).trim();
    if (!spec) {
      return [...rows].sort((a, b) => {
        if (a === b) return 0;
        if (a === undefined || a === null) return 1;
        if (b === undefined || b === null) return -1;
        return a > b ? 1 : -1;
      });
    }
    const [path, direction] = spec.split(':');
    const dir = str(direction || 'asc').toLowerCase() === 'desc' ? -1 : 1;
    return [...rows].sort((a, b) => {
      const av = getPath(a, path.trim());
      const bv = getPath(b, path.trim());
      if (av === bv) return 0;
      if (av === undefined || av === null) return 1;
      if (bv === undefined || bv === null) return -1;
      return (av > bv ? 1 : -1) * dir;
    });
  }

  function queryTracks(player) {
    const queue = player?.queue;
    if (!queue) return [];
    if (Array.isArray(queue)) return queue;
    return Array.isArray(queue.tracks) ? queue.tracks : [];
  }

  function trackInfo(track) {
    const info = track?.info || track?.track?.info || track?.data?.info || null;
    return info ? {
      title: str(info.title), author: str(info.author), length: num(info.length),
      uri: str(info.uri), identifier: str(info.identifier), artwork: str(info.artworkUrl || info.artwork),
      isStream: !!info.isStream,
    } : { title: '', author: '', length: 0, uri: '', identifier: '', artwork: '', isStream: false };
  }

  function invokeRoot(name, ctx, args = {}) {
    const guild = guildOf(ctx, args.guild);
    const channel = channelOf(ctx, args.channel);
    const member = memberOf(ctx, args.member);
    const userId = str(args.userId);
    const roleId = str(args.roleId);
    const roots = {
      client,
      channel,
      guild,
      member,
      message: ctx?.message || ctx?.newMessage || null,
      interaction: ctx?.interaction || null,
      thread: channel || channelOf(ctx, args.thread),
      user: ctx?.user || ctx?.author || ctx?.interaction?.user || (userId ? client?.users?.cache?.get(userId) : null),
      role: (roleId ? guild?.roles?.cache?.get(roleId) : null) || ctx?.role || null,
      voice: (member?.voice && typeof member.voice === 'object' ? member.voice : null) || ctx?.newState || ctx?.oldState || null,
      presence: ctx?.newPresence || ctx?.oldPresence || null,
    };
    if (roots[name]) return roots[name];
    const [head, ...rest] = String(name).split('.');
    let value = roots[head] || null;
    for (const key of rest) value = value ? value[key] : null;
    return value || null;
  }

  function interpolate(template, values = {}) {
    return str(template).replace(/\{([\w.-]+)\}/g, (_, key) => str(values[key] ?? globals[key] ?? '', ''));
  }

  function componentsFrom(value) {
    const list = arr(value).flat(3).filter(Boolean);
    if (!list.length || !deps.ActionRowBuilder) return undefined;
    const rows = [];
    for (const entry of list) {
      // Components V2 objects (container, text display, separator, …) are sent
      // as raw JSON; discord.js versions without V2 support reject them and the
      // runtime reports the API error instead of silently dropping content.
      if (typeof entry?.type === 'number' && entry.type >= 9) { rows.push(entry); continue; }
      if (entry?.constructor?.name === 'ActionRowBuilder') { rows.push(entry); continue; }
      if (entry?.type === 'row' || Array.isArray(entry?.components)) {
        rows.push(new deps.ActionRowBuilder().addComponents(...componentsFrom(entry.components || []).flatMap((r) => r.components || [r])));
        continue;
      }
      let component = null;
      if (entry?.constructor?.name?.includes('Builder')) component = entry;
      else if (entry?.type === 'select' || entry?.kind) {
        const kind = str(entry.kind || 'String').toLowerCase();
        const Builder = kind === 'user' ? deps.UserSelectMenuBuilder
          : kind === 'role' ? deps.RoleSelectMenuBuilder
            : kind === 'channel' ? deps.ChannelSelectMenuBuilder
              : kind === 'mentionable' ? deps.MentionableSelectMenuBuilder
                : deps.StringSelectMenuBuilder;
        if (Builder) {
          component = new Builder().setCustomId(str(entry.customId || 'flow_select')).setPlaceholder(str(entry.placeholder || 'Choose…'))
            .setMinValues(num(entry.minValues, 1)).setMaxValues(num(entry.maxValues, 1));
          if (kind === 'string' && Array.isArray(entry.options)) {
            component.addOptions(entry.options.slice(0, 25).map((o) => ({
              label: str(o.label || o.value), value: str(o.value || o.label),
              ...(o.description ? { description: str(o.description) } : {}),
              ...(o.emoji ? { emoji: str(o.emoji) } : {}),
            })));
          }
          if (entry.disabled) component.setDisabled?.(true);
        }
      } else if (entry?.label || entry?.customId) {
        component = new deps.ButtonBuilder()
          .setCustomId(str(entry.customId || entry.label || 'flow_button'))
          .setLabel(str(entry.label || 'Button'))
          .setStyle(deps.ButtonStyle?.[entry.style] ?? deps.ButtonStyle?.Primary ?? 1)
          .setDisabled(!!entry.disabled);
        if (entry.emoji) component.setEmoji(str(entry.emoji));
        if (entry.url) { component.setURL?.(str(entry.url)); component.setStyle?.(deps.ButtonStyle?.Link ?? 5); }
      }
      if (!component) continue;
      const last = rows[rows.length - 1];
      if (last?.components && last.components.length < 5 && !entry?.type?.includes?.('row')) last.addComponents(component);
      else rows.push(new deps.ActionRowBuilder().addComponents(component));
    }
    return rows.length ? rows : undefined;
  }

  function embedsFrom(value) {
    const list = arr(value).flat(3).filter(Boolean);
    if (!list.length || !deps.EmbedBuilder) return undefined;
    return list.map((entry) => {
      if (entry?.constructor?.name === 'EmbedBuilder') return entry;
      const e = obj(entry);
      const embed = new deps.EmbedBuilder();
      if (e.title) embed.setTitle(str(e.title));
      if (e.description) embed.setDescription(str(e.description));
      if (e.url) embed.setURL(str(e.url));
      if (e.color) embed.setColor(str(e.color));
      if (e.image) embed.setImage(str(e.image));
      if (e.thumbnail) embed.setThumbnail(str(e.thumbnail));
      if (e.footer) embed.setFooter({ text: str(e.footer) });
      if (Array.isArray(e.fields)) embed.addFields(e.fields.slice(0, 25).map((f) => ({
        name: str(f.name, 'Field'), value: str(f.value, '—'), inline: !!f.inline,
      })));
      return embed;
    });
  }

  function payload(args = {}) {
    const output = {};
    if (args.content !== undefined && args.content !== null && str(args.content).length) output.content = str(args.content);
    const embeds = embedsFrom(args.embeds);
    if (embeds) output.embeds = embeds;
    const components = componentsFrom(args.components || args.component);
    if (components) output.components = components;
    if (args.files) output.files = arr(args.files).filter(Boolean);
    if (args.tts) output.tts = true;
    if (args.allowedMentions) output.allowedMentions = obj(args.allowedMentions);
    return output;
  }

  function interactionOf(ctx, args = {}) {
    return args.interaction || ctx?.interaction || ctx?.modalInteraction || null;
  }

  function messageOf(ctx, args = {}) {
    return args.message || ctx?.message || null;
  }

  function memberOf(ctx, args = {}) {
    return args.member || ctx?.member || ctx?.interaction?.member || null;
  }

  function modalFrom(value, fallback = {}) {
    if (value?.constructor?.name === 'ModalBuilder') return value;
    if (!deps.ModalBuilder) return null;
    const spec = obj(value);
    const modal = new deps.ModalBuilder()
      .setCustomId(str(spec.customId || fallback.customId || 'flow_modal'))
      .setTitle(str(spec.title || fallback.title || 'Flow modal').slice(0, 45));
    for (const input of arr(spec.inputs || fallback.inputs).slice(0, 5)) {
      const field = new deps.TextInputBuilder()
        .setCustomId(str(input.customId || 'input'))
        .setLabel(str(input.label || 'Input').slice(0, 45))
        .setStyle(str(input.style).toLowerCase() === 'paragraph' ? deps.TextInputStyle?.Paragraph : deps.TextInputStyle?.Short)
        .setRequired(input.required !== false);
      if (input.placeholder) field.setPlaceholder(str(input.placeholder));
      if (input.value) field.setValue(str(input.value));
      modal.addComponents(new deps.ActionRowBuilder().addComponents(field));
    }
    return modal;
  }

  async function safeStoragePath(value, fallback) {
    const pathModule = await import('node:path');
    const os = await import('node:os');
    const raw = str(value || fallback);
    const root = pathModule.resolve(process.cwd());
    const temp = pathModule.resolve(os.tmpdir());
    const resolved = pathModule.resolve(root, raw);
    const allowed = resolved === root || resolved.startsWith(`${root}${pathModule.sep}`)
      || resolved === temp || resolved.startsWith(`${temp}${pathModule.sep}`);
    if (!allowed) throw new Error('Database path must stay inside the bot working directory or the OS temp directory');
    return resolved;
  }

  async function jsonDbInit() {
    const fsp = await import('node:fs/promises');
    const path = await import('node:path');
    const file = await safeStoragePath(project.database?.jsonPath, 'data/flow-db.json');
    db.file = file;
    db.backend = 'json';
    try {
      db.store = JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch {
      db.store = { collections: {} };
    }
    if (!db.store.collections) db.store.collections = {};
    await fsp.mkdir(path.dirname(file), { recursive: true });
    db.ready = true;
    return db;
  }

  async function saveJson() {
    const fsp = await import('node:fs/promises');
    const path = await import('node:path');
    const file = db.file;
    const temp = `${file}.${process.pid}.tmp`;
    const backup = `${file}.bak`;
    db.queue = db.queue.then(async () => {
      await fsp.mkdir(path.dirname(file), { recursive: true });
      try { await fsp.copyFile(file, backup); } catch { /* first write */ }
      await fsp.writeFile(temp, JSON.stringify(db.store, null, 2), 'utf8');
      await fsp.rename(temp, file);
    });
    return db.queue;
  }

  async function dbInit() {
    if (db.ready) return db;
    const backend = str(project.database?.backend || 'json').toLowerCase();
    if (backend === 'sqlite') {
      const { Sequelize } = await import('sequelize');
      const env = project.database?.env || 'DATABASE_URL';
      const fallbackPath = await safeStoragePath(project.database?.jsonPath, 'data/flow.sqlite');
      const fallback = `sqlite:${fallbackPath.replace(/\.json$/, '.sqlite')}`;
      const url = process.env[env] || fallback;
      db.connection = new Sequelize(url, { logging: false });
      await db.connection.query('CREATE TABLE IF NOT EXISTS flow_records (collection TEXT NOT NULL, key TEXT NOT NULL, value TEXT, PRIMARY KEY (collection, key))');
      db.backend = 'sqlite';
    } else if (backend === 'mongodb') {
      const { MongoClient } = deps.mongodb || await import('mongodb');
      const env = project.database?.env || 'DATABASE_URL';
      db.connection = new MongoClient(process.env[env] || 'mongodb://127.0.0.1:27017/cascade_flow');
      await db.connection.connect();
      db.collection = db.connection.db().collection('flow_records');
      await db.collection.createIndex({ collection: 1, key: 1 }, { unique: true });
      db.backend = 'mongodb';
    } else {
      await jsonDbInit();
    }
    db.ready = true;
    return db;
  }

  function filterRows(rows, filter) {
    if (!filter || typeof filter !== 'object') return rows;
    return rows.filter((row) => Object.entries(filter).every(([key, value]) => {
      const actual = key.includes('.') ? key.split('.').reduce((v, k) => (v == null ? v : v[k]), row) : row[key];
      return actual === value || String(actual) === String(value);
    }));
  }

  async function dbSet(collection, key, value) {
    await dbInit();
    const coll = str(collection || 'default');
    const id = str(key);
    if (db.backend === 'json') {
      db.store.collections[coll] ||= {};
      db.store.collections[coll][id] = value;
      await saveJson();
    } else if (db.backend === 'sqlite') {
      await db.connection.query(
        'INSERT INTO flow_records (collection, key, value) VALUES (?, ?, ?) ON CONFLICT(collection, key) DO UPDATE SET value = excluded.value',
        { replacements: [coll, id, JSON.stringify(value)] },
      );
    } else {
      await db.collection.updateOne(
        { collection: coll, key: id },
        { $set: { collection: coll, key: id, value, updatedAt: new Date() } },
        { upsert: true },
      );
    }
    return value;
  }

  async function dbGet(collection, key) {
    await dbInit();
    const coll = str(collection || 'default');
    const id = str(key);
    if (db.backend === 'json') return db.store.collections[coll]?.[id];
    if (db.backend === 'sqlite') {
      const [rows] = await db.connection.query('SELECT value FROM flow_records WHERE collection = ? AND key = ? LIMIT 1', { replacements: [coll, id] });
      return rows[0] ? JSON.parse(rows[0].value) : undefined;
    }
    const row = await db.collection.findOne({ collection: coll, key: id });
    return row?.value;
  }

  async function dbAll(collection) {
    await dbInit();
    const coll = str(collection || 'default');
    if (db.backend === 'json') return Object.entries(db.store.collections[coll] || {}).map(([key, value]) => ({ key, value }));
    if (db.backend === 'sqlite') {
      const [rows] = await db.connection.query('SELECT key, value FROM flow_records WHERE collection = ?', { replacements: [coll] });
      return rows.map((r) => ({ key: r.key, value: JSON.parse(r.value) }));
    }
    return (await db.collection.find({ collection: coll }).toArray()).map((r) => ({ key: r.key, value: r.value }));
  }

  async function dbDelete(collection, key) {
    await dbInit();
    const coll = str(collection || 'default');
    const id = str(key);
    if (db.backend === 'json') {
      const existed = !!db.store.collections[coll]?.[id];
      if (db.store.collections[coll]) delete db.store.collections[coll][id];
      await saveJson();
      return existed;
    }
    if (db.backend === 'sqlite') {
      const [rows] = await db.connection.query('SELECT key FROM flow_records WHERE collection = ? AND key = ?', { replacements: [coll, id] });
      await db.connection.query('DELETE FROM flow_records WHERE collection = ? AND key = ?', { replacements: [coll, id] });
      return rows.length > 0;
    }
    const result = await db.collection.deleteOne({ collection: coll, key: id });
    return !!result.deletedCount;
  }

  async function openaiClient(args = {}) {
    const apiKey = process.env[str(args.env || 'OPENAI_API_KEY')];
    if (!apiKey) throw new Error(`Missing ${str(args.env || 'OPENAI_API_KEY')} in the environment`);
    const imported = deps.openai || await import('openai');
    const OpenAI = imported.default || imported.OpenAI;
    const baseURL = process.env[str(args.baseUrlEnv || 'OPENAI_BASE_URL')] || undefined;
    return new OpenAI({
      apiKey,
      ...(baseURL ? { baseURL } : {}),
      timeout: Math.max(1000, num(args.timeoutMs, 30000)),
      maxRetries: Math.max(0, Math.min(5, num(args.retries, 2))),
    });
  }

  async function assertPublicHttpUrl(url, label = 'HTTP') {
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error(`${label} URL is invalid`); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(`${label} only supports http and https URLs`);
    if (process.env.FLOW_ALLOW_PRIVATE_HTTP === '1') return parsed;
    const net = await import('node:net');
    const dns = await import('node:dns/promises');
    const host = parsed.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local') || host === '0.0.0.0') {
      throw new Error(`${label} cannot reach a private or local host; set FLOW_ALLOW_PRIVATE_HTTP=1 to opt in`);
    }
    const addresses = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
    for (const entry of addresses) {
      const address = String(entry.address || '').toLowerCase();
      const privateV4 = /^10\./.test(address) || /^127\./.test(address) || /^192\.168\./.test(address)
        || /^169\.254\./.test(address) || /^172\.(1[6-9]|2\d|3[01])\./.test(address) || address === '0.0.0.0';
      const privateV6 = address === '::1' || address.startsWith('fc') || address.startsWith('fd') || address.startsWith('fe80:');
      if (privateV4 || privateV6) throw new Error(`${label} cannot reach a private or local address; set FLOW_ALLOW_PRIVATE_HTTP=1 to opt in`);
    }
    return parsed;
  }

  async function httpRequest(args = {}) {
    const rawUrl = str(args.url);
    if (!rawUrl) throw new Error('HTTP request needs a URL');
    const target = new URL(rawUrl);
    for (const [key, value] of Object.entries(obj(args.query))) {
      if (value !== undefined && value !== null) target.searchParams.set(key, str(value));
    }
    const url = target.toString();
    await assertPublicHttpUrl(url);
    const method = str(args.method || 'GET').toUpperCase();
    const headers = { ...obj(args.headers) };
    for (const [key, value] of Object.entries(headers)) headers[key] = str(value);
    if (args.authEnv && process.env[str(args.authEnv)]) headers.authorization = `Bearer ${process.env[str(args.authEnv)]}`;
    let body;
    if (args.body !== undefined && args.body !== null && !['GET', 'HEAD'].includes(method)) {
      const bodyType = str(args.bodyType || 'json');
      if (bodyType === 'form') {
        body = new URLSearchParams(Object.entries(obj(args.body)).map(([k, v]) => [k, str(v)])).toString();
        if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/x-www-form-urlencoded';
      } else if (bodyType === 'text') {
        body = str(args.body);
        if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'text/plain; charset=utf-8';
      } else {
        body = typeof args.body === 'string' ? args.body : JSON.stringify(args.body);
        if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
      }
    }
    const timeout = Math.max(1000, num(args.timeoutMs, 10000));
    const retries = Math.max(0, Math.min(5, num(args.retries, 2)));
    const retryStatuses = new Set(str(args.retryStatus || '429,500,502,503,504').split(',').map((s) => Number(s.trim())).filter(Number.isFinite));
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        const res = await fetch(url, { method, headers, body, signal: controller.signal, redirect: 'manual' });
        clearTimeout(timer);
        const text = await res.text();
        let parsed = text;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* text response */ }
        const responseHeaders = Object.fromEntries(res.headers.entries());
        if (!res.ok && attempt < retries && (retryStatuses.size === 0 || retryStatuses.has(res.status))) {
          lastError = new Error(`HTTP ${res.status}`);
          await sleep(250 * (attempt + 1));
          continue;
        }
        return { status: res.status, ok: res.ok, body: parsed, headers: responseHeaders, url };
      } catch (error) {
        clearTimeout(timer);
        lastError = error;
        if (attempt < retries) await sleep(250 * (attempt + 1));
      }
    }
    return { status: 0, ok: false, body: null, headers: {}, url, error: str(lastError?.message || 'HTTP request failed') };
  }

  async function musicManager(args = {}) {
    if (music.manager) return music.manager;
    const imported = deps.shoukaku || await import('shoukaku');
    const nodes = arr(project.lavalink?.nodes || args.nodes).map((node) => ({
      name: str(node.name || 'main'),
      url: str(node.url || 'localhost:2333'),
      auth: process.env[str(node.authEnv || 'LAVALINK_PASSWORD')] || '',
      secure: !!node.secure,
    })).filter((node) => node.auth);
    if (!nodes.length) throw new Error('Lavalink is not configured; set project.lavalink.nodes and LAVALINK_PASSWORD');
    const connector = new imported.Connectors.DiscordJS(client);
    music.manager = new imported.Shoukaku(connector, nodes, {
      moveOnDisconnect: true, resume: true, resumeTimeout: 60, reconnectTries: 5,
      restTimeout: 15000, userAgent: 'CascadeFlow/1.0',
    });
    // Shoukaku exposes nodes as a Map (v4) or a Collection-like object (v3).
    if (!music.manager.getIdealNode && music.manager.nodes) {
      const nodeList = typeof music.manager.nodes.values === 'function' ? [...music.manager.nodes.values()] : [];
      music.manager.getIdealNode = () => nodeList.find((node) => node?.state === 2 || node?.state === 'CONNECTED') || nodeList[0] || null;
    }
    return music.manager;
  }

  async function callFunction(ctx, name, args = {}) {
    const fn = functions[str(name)];
    if (typeof fn !== 'function') throw new Error(`Function “${str(name)}” is not defined. Create a Function script with that name.`);
    const callArgs = { ...obj(args.args) };
    for (const [key, value] of Object.entries(obj(args))) {
      if (key.startsWith('param:')) callArgs[key.slice(6)] = value;
    }
    // Errors propagate to Try/Catch, Retry and the compiled event wrapper.
    return { result: await fn(callArgs, ctx) };

  }

  async function op(ctx, name, rawArgs = {}) {
    const args = obj(rawArgs);
    switch (name) {
      case 'client.create': return { client };
      case 'client.login': {
        const token = process.env[str(args.tokenEnv || project.tokenEnv || 'DISCORD_TOKEN')];
        if (!token) throw new Error(`Missing ${str(args.tokenEnv || project.tokenEnv || 'DISCORD_TOKEN')}`);
        if (!client.isReady?.()) await client.login(token);
        return {};
      }
      case 'client.destroy': await client.destroy(); return {};
      case 'config.note': return {};
      /* ----------------------------------------------------- bot + lookups */
      case 'bot.info': {
        const botUser = client?.user || null;
        const guilds = client?.guilds?.cache?.size ?? 0;
        return {
          id: str(botUser?.id),
          username: str(botUser?.username),
          avatar: botUser?.displayAvatarURL ? botUser.displayAvatarURL({ size: 256 }) : str(botUser?.avatarURL?.()),
          user: botUser,
          uptime: num(client?.uptime),
          latency: num(client?.ws?.ping),
          guildCount: guilds,
          applicationId: str(client?.application?.id || botUser?.id),
        };
      }
      case 'bot.property': {
        const botUser = client?.user || null;
        const values = {
          id: botUser?.id, username: botUser?.username,
          avatar: botUser?.displayAvatarURL?.({ size: 256 }),
          avatarURL: botUser?.displayAvatarURL?.({ size: 256 }),
          user: botUser, uptime: client?.uptime, latency: client?.ws?.ping,
          guildCount: client?.guilds?.cache?.size, channelCount: client?.channels?.cache?.size,
          applicationId: client?.application?.id, applicationName: client?.application?.name,
          readyAt: client?.readyAt, tag: botUser?.tag,
        };
        return { value: values[str(args.property)] ?? null };
      }
      case 'discord.fetchUser': {
        const id = str(args.userId || args.id);
        if (!id) return { user: args.fallback || null };
        try {
          const user = await client.users.fetch(id);
          return { user };
        } catch (error) {
          if (args.fallback !== undefined) return { user: args.fallback };
          throw new Error(`Could not fetch user ${id}: ${error.message}`);
        }
      }
      case 'discord.fetchGuild': {
        const id = str(args.guildId || args.id);
        if (!id) throw new Error('Fetch Guild needs a guild id');
        return { guild: await client.guilds.fetch(id) };
      }
      case 'discord.fetchChannel': {
        const id = str(args.channelId || args.id);
        if (!id) throw new Error('Fetch Channel needs a channel id');
        return { channel: await client.channels.fetch(id) };
      }
      case 'discord.fetchMember': {
        const guild = guildOf(ctx, args.guild);
        const id = str(args.userId || args.id);
        if (!guild || !id) throw new Error('Fetch Member needs a guild and user id');
        return { member: await guild.members.fetch(id) };
      }
      case 'discord.botPermissions': {
        const channel = channelOf(ctx, args.channel);
        const guild = guildOf(ctx, args.guild) || channel?.guild;
        const me = guild?.members?.me || (guild?.members?.fetchMe ? await guild.members.fetchMe() : null);
        const perms = channel?.permissionsFor?.(me) || null;
        const wanted = str(args.permissions || 'ViewChannel,SendMessages').split(',').map((s) => s.trim()).filter(Boolean);
        const missing = perms ? wanted.filter((name) => !perms.has?.(name)) : wanted;
        return { allowed: !!perms && missing.length === 0, missing };
      }
      case 'discord.user.get': {
        const user = args.user || ctx?.user || ctx?.author || ctx?.interaction?.user || ctx?.message?.author || null;
        if (!user) return { value: null };
        const property = str(args.property || 'id');
        let value;
        if (property === 'avatarURL') value = user.displayAvatarURL?.({ size: 256 }) || user.avatarURL?.();
        else if (property === 'displayName') value = user.displayName || user.globalName || user.username;
        else if (property === 'isBot') value = !!user.bot;
        else if (property === 'createdAt') value = user.createdAt?.toISOString?.() || null;
        else if (property === 'bannerURL') value = user.bannerURL?.({ size: 512 }) || null;
        else value = getPath(user, property);
        return { value: value ?? null, id: str(user.id), username: str(user.username),
          displayName: str(user.displayName || user.globalName || user.username),
          avatarURL: user.displayAvatarURL?.({ size: 256 }) || '', isBot: !!user.bot,
          createdAt: user.createdAt?.toISOString?.() || null };
      }
      case 'discord.member.get': {
        const member = memberOf(ctx, args);
        if (!member) return { value: null };
        const property = str(args.property || 'displayName');
        let value;
        if (property === 'roles') value = member.roles?.cache ? [...member.roles.cache.keys()] : [];
        else if (property === 'joinedAt') value = member.joinedAt?.toISOString?.() || null;
        else if (property === 'permissions') value = member.permissions?.toArray?.() || [];
        else if (property === 'isOwner') value = member.guild?.ownerId === member.id;
        else value = getPath(member, property);
        return {
          value: value ?? null,
          displayName: str(member.displayName || member.user?.username),
          nickname: str(member.nickname), roles: member.roles?.cache ? [...member.roles.cache.keys()] : [],
          joinedAt: member.joinedAt?.toISOString?.() || null,
        };
      }
      case 'discord.member.hasRole': {
        const member = memberOf(ctx, args);
        const role = args.role || null;
        const wanted = str(args.roleId || role?.id || role?.name || '');
        if (!member?.roles?.cache) return { value: false };
        const found = role?.id
          ? member.roles.cache.has(role.id)
          : [...member.roles.cache.values()].some((r) => r.id === wanted || r.name === wanted || r.name.toLowerCase() === wanted.toLowerCase());
        return { value: !!found };
      }
      case 'discord.member.nickname': {
        const member = memberOf(ctx, args);
        if (!member?.setNickname) throw new Error('No member to rename');
        await member.setNickname(str(args.nickname) || null, str(args.reason) || undefined);
        return {};
      }
      case 'discord.member.timeoutRemove': {
        const member = memberOf(ctx, args);
        if (!member?.timeout) throw new Error('No member to update');
        await member.timeout(null, str(args.reason) || undefined);
        return {};
      }
      case 'discord.member.unban': {
        const guild = guildOf(ctx, args.guild);
        if (!guild) throw new Error('Unban needs a guild');
        await guild.bans.remove(str(args.userId || args.id), str(args.reason) || undefined);
        return {};
      }
      case 'discord.guild.get': {
        const guild = guildOf(ctx, args.guild);
        if (!guild) return { value: null };
        const property = str(args.property || 'name');
        let value;
        if (property === 'icon') value = guild.iconURL?.({ size: 256 }) || null;
        else if (property === 'createdAt') value = guild.createdAt?.toISOString?.() || null;
        else value = getPath(guild, property);
        return {
          value: value ?? null, id: str(guild.id), name: str(guild.name),
          icon: guild.iconURL?.({ size: 256 }) || '', ownerId: str(guild.ownerId),
          memberCount: num(guild.memberCount), createdAt: guild.createdAt?.toISOString?.() || null,
        };
      }
      case 'discord.channel.get': {
        const channel = channelOf(ctx, args.channel);
        if (!channel) return { value: null };
        const property = str(args.property || 'name');
        let value;
        if (property === 'isThread') value = !!channel.isThread?.();
        else if (property === 'isVoice') value = !!channel.isVoiceBased?.();
        else if (property === 'isText') value = !!channel.isTextBased?.();
        else if (property === 'createdAt') value = channel.createdAt?.toISOString?.() || null;
        else value = getPath(channel, property);
        return {
          value: value ?? null, id: str(channel.id), name: str(channel.name),
          type: channel.type ?? null, parentId: str(channel.parentId),
        };
      }
      case 'discord.role.get': {
        const guild = guildOf(ctx, args.guild);
        const role = args.role || (guild && args.roleId ? guild.roles.cache.get(str(args.roleId)) : null) || ctx?.role || null;
        if (!role) return { value: null };
        const property = str(args.property || 'name');
        let value;
        if (property === 'color') value = role.hexColor || null;
        else if (property === 'permissions') value = role.permissions?.toArray?.() || [];
        else if (property === 'createdAt') value = role.createdAt?.toISOString?.() || null;
        else value = getPath(role, property);
        return { value: value ?? null, id: str(role.id), name: str(role.name), color: role.hexColor || '', position: num(role.position) };
      }
      case 'discord.guild.channels': {
        const guild = guildOf(ctx, args.guild);
        const channels = guild?.channels?.cache ? [...guild.channels.cache.values()] : [];
        return { channels, count: channels.length };
      }
      case 'discord.guild.roles': {
        const guild = guildOf(ctx, args.guild);
        const roles = guild?.roles?.cache ? [...guild.roles.cache.values()] : [];
        return { roles, count: roles.length };
      }
      case 'discord.guild.members': {
        const guild = guildOf(ctx, args.guild);
        if (!guild?.members?.fetch) throw new Error('Fetch Members needs a guild');
        const fetched = await guild.members.fetch({ limit: Math.max(1, Math.min(1000, num(args.limit, 100))) });
        const members = fetched?.values ? [...fetched.values()] : arr(fetched);
        return { members, count: members.length };
      }
      case 'discord.channel.edit': {
        const channel = channelOf(ctx, args.channel);
        if (!channel?.edit) throw new Error('No channel to edit');
        const patch = {};
        if (args.name) patch.name = str(args.name);
        if (args.topic !== undefined && args.topic !== '') patch.topic = str(args.topic);
        if (args.nsfw !== undefined) patch.nsfw = !!args.nsfw;
        if (args.slowmode !== undefined) patch.rateLimitPerUser = Math.max(0, num(args.slowmode));
        if (args.parentId) patch.parent = str(args.parentId);
        await channel.edit(patch, str(args.reason) || undefined);
        return {};
      }
      case 'discord.channel.categoryCreate': {
        const guild = guildOf(ctx, args.guild);
        if (!guild?.channels?.create) throw new Error('Create Category needs a guild');
        const channel = await guild.channels.create({ name: str(args.name || 'Category'), type: channelType('category', deps), position: num(args.position) });
        return { channel };
      }
      case 'discord.channel.overwrite': {
        const channel = channelOf(ctx, args.channel);
        const id = str(args.targetId || args.id);
        if (!channel?.permissionOverwrites || !id) throw new Error('Permission overwrite needs a channel and role/user id');
        const options = {};
        for (const name of str(args.allow).split(',').map((s) => s.trim()).filter(Boolean)) options[name] = true;
        for (const name of str(args.deny).split(',').map((s) => s.trim()).filter(Boolean)) options[name] = false;
        await channel.permissionOverwrites.edit(id, options, { type: str(args.type) === 'member' ? 1 : 0 });
        return {};
      }
      case 'discord.guild.invites': {
        const guild = guildOf(ctx, args.guild);
        const invites = guild?.invites?.fetch ? await guild.invites.fetch() : [];
        const list = invites?.values ? [...invites.values()] : arr(invites);
        return { invites: list, count: list.length };
      }
      case 'discord.thread.archive': {
        const thread = channelOf(ctx, args.thread || args.channel);
        if (!thread?.setArchived) throw new Error('No thread to archive');
        await thread.setArchived(bool(args.archived, true), str(args.reason) || undefined);
        if (args.locked) await thread.setLocked?.(true);
        return {};
      }
      case 'discord.interaction.get': {
        const interaction = interactionOf(ctx, args);
        if (!interaction) return { value: null };
        const property = str(args.property || 'commandName');
        const value = property === 'commandName' ? interaction.commandName
          : property === 'customId' ? interaction.customId
            : getPath(interaction, property);
        return {
          value: value ?? null,
          commandName: str(interaction.commandName), customId: str(interaction.customId),
          user: interaction.user, member: interaction.member, guild: interaction.guild, channel: interaction.channel,
        };
      }
      case 'discord.interaction.optionTyped': {
        const interaction = interactionOf(ctx, args);
        const name = str(args.name);
        if (!interaction?.options) return { value: args.fallback ?? null, focused: false };
        const type = str(args.type || 'string');
        let value;
        try {
          if (type === 'user') value = interaction.options.getUser?.(name);
          else if (type === 'member') value = interaction.options.getMember?.(name);
          else if (type === 'channel') value = interaction.options.getChannel?.(name);
          else if (type === 'role') value = interaction.options.getRole?.(name);
          else if (type === 'mentionable') value = interaction.options.getMentionable?.(name);
          else if (type === 'attachment') value = interaction.options.getAttachment?.(name);
          else value = interaction.options.get?.(name);
        } catch { value = undefined; }
        if (value === undefined || value === null) value = args.fallback ?? null;
        return { value, focused: !!interaction.options.getFocused };
      }
      case 'discord.command.args': {
        const message = ctx?.message || null;
        const content = str(message?.content || ctx?.content || '');
        const prefix = str(project?.prefix || '!');
        const parts = content.startsWith(prefix) ? content.slice(prefix.length).trim().split(/\s+/).filter(Boolean) : content.trim().split(/\s+/).filter(Boolean);
        return { args: arr(ctx?.args).length ? arr(ctx.args) : parts.slice(1), text: parts.slice(1).join(' '), count: Math.max(0, parts.length - 1) };
      }
      case 'presence.set': {
        const type = str(args.activityType || 'Playing');
        const activity = { name: str(args.text || args.name || 'Cascade Flow'), type: deps.ActivityType?.[type] ?? deps.ActivityType?.Playing };
        if (type === 'Custom' && deps.ActivityType) activity.type = deps.ActivityType.Custom;
        if (args.url) activity.url = str(args.url);
        client.user?.setPresence({ status: str(args.status || 'online'), activities: [activity] });
        return {};
      }
      case 'presence.rotate': {
        const lines = str(args.activities || '').split('\n').map((s) => s.trim()).filter(Boolean);
        if (!lines.length) return {};
        let i = 0;
        const apply = () => client.user?.setPresence({ activities: [{ name: lines[i++ % lines.length] }], status: 'online' });
        apply();
        const timer = setInterval(apply, Math.max(10, num(args.intervalSeconds, 30)) * 1000);
        timer.unref?.();
        return {};
      }
      case 'error.handle': {
        if (bool(args.log, true)) console.error('[flow]', args.error || ctx?.error);
        if (bool(args.reply, false) && ctx?.interaction) {
          const method = ctx.interaction.deferred || ctx.interaction.replied ? 'editReply' : 'reply';
          await ctx.interaction[method]({ content: 'Something went wrong. Please try again.', ephemeral: true }).catch(() => {});
        }
        return {};
      }
      case 'discord.invoke': {
        const targetName = str(args.dcTarget);
        const method = str(args.dcMethod);
        const target = invokeRoot(targetName, ctx, args);
        if (!target) throw new Error(`discord.invoke: “${targetName}” is not available for this event`);
        if (!/^[A-Za-z][A-Za-z0-9]*$/.test(method) || typeof target[method] !== 'function') {
          throw new Error(`discord.invoke: ${targetName}.${method}() is not available in this discord.js version`);
        }
        const mode = str(args.dcMode, 'args');
        let callArgs;
        if (mode === 'object') callArgs = [obj(args.options)];
        else if (mode === 'mixed') callArgs = [args.id ?? '', obj(args.options)];
        else callArgs = arr(args.dcKeys).map((key) => args[key]).filter((value) => value !== undefined && value !== '');
        const result = await target[method](...callArgs);
        return { result };
      }
      case 'discord.interaction.reply':
      case 'discord.interaction.followUp':
      case 'discord.interaction.editReply': {
        const interaction = interactionOf(ctx, args);
        if (!interaction) {
          // Prefix commands have a message context instead of an interaction.
          // Route the shared Reply node through the message so one graph can
          // be reused by both slash and prefix scripts.
          const message = messageOf(ctx, args);
          if (!message) throw new Error('No interaction or message in this context');
          const body = payload(args);
          if (name.endsWith('editReply') || name.endsWith('followUp') || args.mode === 'followUp') {
            const target = message.channel || message;
            const sent = await target.send(body);
            return { message: sent };
          }
          const sent = await message.reply(body);
          return { message: sent };
        }
        const method = name.endsWith('followUp') ? 'followUp' : name.endsWith('editReply') ? 'editReply' : (args.mode === 'followUp' ? 'followUp' : args.mode === 'editReply' ? 'editReply' : 'reply');
        const body = payload(args);
        if (bool(args.ephemeral, false) && method !== 'editReply') body.ephemeral = true;
        if (method === 'editReply') await interaction.editReply(body);
        else await interaction[method](body);
        return {};
      }
      case 'discord.interaction.defer': {
        const interaction = interactionOf(ctx, args);
        if (!interaction) throw new Error('No interaction in this context');
        const method = args.mode === 'deferUpdate' ? 'deferUpdate' : 'deferReply';
        await interaction[method]({ ephemeral: bool(args.ephemeral, false) });
        return {};
      }
      case 'discord.interaction.autocomplete': {
        const interaction = interactionOf(ctx, args);
        if (!interaction) throw new Error('No interaction in this context');
        await interaction.respond(arr(args.choices).map((c) => (typeof c === 'string' ? { name: c, value: c } : { name: str(c.name ?? c.value), value: c.value ?? c.name })));
        return {};
      }
      case 'discord.commands.register': return { registered: !!client.isReady?.() };
      case 'discord.message.reply': {
        const message = messageOf(ctx, args);
        if (!message) throw new Error('No message in this context');
        const body = payload(args);
        if (!bool(args.mention, true) && message.author) body.allowedMentions = { repliedUser: false };
        const sent = await message.reply(body);
        return { message: sent };
      }
      case 'discord.message.send': {
        const channel = channelOf(ctx, args.channel);
        if (!channel?.send) throw new Error('No sendable channel in this context');
        const sent = await channel.send(payload(args));
        return { message: sent };
      }
      case 'discord.message.edit': {
        const message = messageOf(ctx, args);
        if (!message?.edit) throw new Error('No message to edit');
        return { message: await message.edit(payload(args)) };
      }
      case 'discord.message.delete': {
        const message = messageOf(ctx, args);
        if (!message?.delete) throw new Error('No message to delete');
        await message.delete();
        return {};
      }
      case 'discord.message.fetch': {
        const channel = channelOf(ctx, args.channel);
        const message = await channel?.messages?.fetch?.(str(args.messageId));
        return { message };
      }
      case 'discord.message.history': {
        const channel = channelOf(ctx, args.channel);
        const messages = await channel?.messages?.fetch?.({ limit: Math.max(1, Math.min(100, num(args.limit, 20))) });
        return { messages: messages ? [...messages.values()] : [] };
      }
      case 'discord.message.collect': {
        const channel = channelOf(ctx, args.channel);
        if (!channel?.awaitMessages) throw new Error('No channel to collect messages from');
        const author = ctx?.message?.author?.id;
        const filter = args.filter === 'same-author' && author ? (m) => m.author.id === author : () => true;
        const collected = await channel.awaitMessages({ filter, max: 1, time: Math.max(1000, num(args.timeSeconds, 30) * 1000) });
        return { message: collected.first() || null };
      }
      case 'discord.message.react': {
        const message = messageOf(ctx, args);
        if (!message?.react) throw new Error('No message to react to');
        await message.react(str(args.emoji || '✅'));
        return {};
      }
      case 'discord.message.pin': {
        const message = messageOf(ctx, args);
        await message?.pin?.();
        return {};
      }
      case 'discord.message.unpin': {
        const message = messageOf(ctx, args);
        if (!message?.unpin) throw new Error('No message to unpin');
        await message.unpin();
        return {};
      }
      case 'discord.message.unreact': {
        const message = messageOf(ctx, args);
        if (!message?.reactions) throw new Error('No message to update');
        const emoji = str(args.emoji);
        if (bool(args.all, false)) {
          for (const reaction of message.reactions.cache.values()) await reaction.users.remove().catch(() => {});
          return {};
        }
        const reaction = emoji
          ? message.reactions.cache.get(emoji) || [...message.reactions.cache.values()].find((r) => r.emoji?.name === emoji || r.emoji?.toString() === emoji)
          : message.reactions.cache.first();
        if (!reaction) return {};
        if (args.user?.id) await reaction.users.remove(args.user.id);
        else await reaction.users.remove();
        return {};
      }
      case 'discord.message.attachment': {
        const channel = channelOf(ctx, args.channel);
        if (!channel?.send) throw new Error('No channel to send the attachment to');
        const path = str(args.path);
        if (!path) throw new Error('Send Attachment needs a file path or URL');
        const name = str(args.name || path.split('/').pop());
        const file = /^https?:\/\//i.test(path) ? path : { attachment: path, name };
        const sent = await channel.send({ ...payload(args), files: [file] });
        return { message: sent };
      }
      case 'discord.message.dm': {
        const user = args.user || ctx?.user || ctx?.author || null;
        if (!user?.send) throw new Error('No user to message');
        const sent = await user.send(payload(args));
        return { message: sent };
      }
      case 'discord.message.typing': {
        const channel = channelOf(ctx, args.channel);
        if (!channel?.sendTyping) throw new Error('No channel to type in');
        await channel.sendTyping();
        return {};
      }
      case 'discord.message.collectMany': {
        const channel = channelOf(ctx, args.channel);
        if (!channel?.awaitMessages) throw new Error('No channel to collect messages from');
        const author = ctx?.message?.author?.id || ctx?.user?.id;
        const filter = str(args.filter || 'same-author') === 'same-author' && author
          ? (m) => m.author?.id === author
          : str(args.filter) === 'not-bot' ? (m) => !m.author?.bot : () => true;
        const collected = await channel.awaitMessages({ filter, max: Math.max(1, num(args.count, 1)), time: Math.max(1000, num(args.timeSeconds, 30) * 1000) });
        const messages = collected?.values ? [...collected.values()] : arr(collected);
        return { messages, message: messages[0] || null };
      }
      case 'discord.message.collectReactions': {
        const message = messageOf(ctx, args);
        if (!message?.awaitReactions) throw new Error('No message to collect reactions from');
        const emoji = str(args.emoji);
        const filter = emoji ? (reaction) => reaction.emoji?.name === emoji || reaction.emoji?.toString() === emoji : () => true;
        const collected = await message.awaitReactions({ filter, max: Math.max(1, num(args.count, 1)), time: Math.max(1000, num(args.timeSeconds, 60) * 1000) });
        const reaction = collected?.first?.() || (collected?.values ? [...collected.values()][0] : null);
        const users = reaction?.users?.cache ? [...reaction.users.cache.values()] : [];
        return { users, reaction };
      }
      case 'discord.message.schedule': {
        const channel = channelOf(ctx, args.channel);
        setTimeout(() => channel?.send?.(payload(args)).catch(() => {}), Math.max(1, num(args.delaySeconds, 60)) * 1000).unref?.();
        return {};
      }
      case 'discord.poll.create': {
        const channel = channelOf(ctx, args.channel);
        if (!channel?.send) throw new Error('No channel for poll');
        const answers = str(args.answers || 'Yes\nNo').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 10);
        const sent = await channel.send({
          poll: { question: { text: str(args.question || 'Vote') }, answers: answers.map((text) => ({ text })), duration: Math.max(1, num(args.durationHours, 24)), allowMultiselect: !!args.multiple },
        });
        return { message: sent };
      }
      case 'embed.create': return { embed: (embedsFrom([args]) || [])[0] || null };
      case 'embed.field': return { field: { name: str(args.name), value: str(args.value), inline: !!args.inline } };
      case 'component.button': {
        if (!deps.ButtonBuilder) throw new Error('discord.js ButtonBuilder is unavailable');
        const b = new deps.ButtonBuilder().setCustomId(str(args.customId || 'flow_button')).setLabel(str(args.label || 'Button'))
          .setStyle(deps.ButtonStyle?.[str(args.style || 'Primary')] ?? deps.ButtonStyle?.Primary ?? 1).setDisabled(!!args.disabled);
        if (args.emoji) b.setEmoji(str(args.emoji));
        return { component: b };
      }
      case 'component.select': {
        const rows = componentsFrom([{ type: 'select', ...args }]);
        return { component: rows?.[0]?.components?.[0] || null };
      }
      case 'component.row': {
        const rows = componentsFrom(args.components);
        return { row: rows?.[0] || null };
      }
      case 'component.textInput': {
        if (!deps.TextInputBuilder) throw new Error('discord.js TextInputBuilder is unavailable');
        const input = new deps.TextInputBuilder()
          .setCustomId(str(args.customId || 'input'))
          .setLabel(str(args.label || 'Input').slice(0, 45))
          .setStyle(str(args.style).toLowerCase() === 'paragraph' ? deps.TextInputStyle?.Paragraph : deps.TextInputStyle?.Short)
          .setRequired(args.required !== false);
        if (args.placeholder) input.setPlaceholder(str(args.placeholder));
        if (args.value) input.setValue(str(args.value));
        if (num(args.minLength) > 0) input.setMinLength?.(num(args.minLength));
        if (num(args.maxLength) > 0) input.setMaxLength?.(num(args.maxLength));
        return { component: input };
      }
      case 'component.v2': {
        const kind = str(args.kind || 'text-display');
        const types = { container: 17, 'text-display': 10, separator: 14, section: 9, thumbnail: 11, 'media-gallery': 12, file: 13 };
        const type = types[kind] ?? 10;
        const component = { type };
        if (kind === 'text-display') component.content = str(args.content || ' ');
        if (kind === 'separator') { component.divider = true; component.spacing = 1; }
        if (kind === 'thumbnail') component.media = { url: str(args.url) };
        if (kind === 'media-gallery') component.items = [{ media: { url: str(args.url) }, spoiler: bool(args.spoiler, false) }];
        if (kind === 'file') component.file = { url: str(args.url) };
        if (kind === 'section') component.components = [{ type: 10, content: str(args.content || ' ') }];
        if (kind === 'container') {
          component.accent_color = args.accent ? Number.parseInt(str(args.accent).replace('#', ''), 16) : undefined;
          component.components = [{ type: 10, content: str(args.content || ' ') }];
        }
        return { component };
      }

      case 'discord.modal.show': {
        const interaction = interactionOf(ctx, args);
        if (!interaction) throw new Error('No interaction for modal');
        const modal = modalFrom(args.modal);
        if (!modal) throw new Error('Could not build modal');
        await interaction.showModal(modal);
        return {};
      }
      case 'discord.component.update': {
        const interaction = interactionOf(ctx, args);
        if (!interaction) throw new Error('No component interaction');
        await interaction.update(payload(args));
        return {};
      }
      case 'discord.component.collect': {
        const message = messageOf(ctx, args);
        if (!message?.awaitMessageComponent) throw new Error('No message to collect from');
        const interaction = await message.awaitMessageComponent({ time: Math.max(1000, num(args.timeSeconds, 60) * 1000) });
        return { interaction };
      }
      case 'discord.guild.info': {
        const guild = guildOf(ctx, args.guild);
        return guild ? { name: guild.name, memberCount: guild.memberCount, ownerId: guild.ownerId, createdAt: guild.createdAt?.toISOString?.() } : {};
      }
      case 'discord.member.info': {
        const member = memberOf(ctx, args);
        return member ? { displayName: member.displayName, joinedAt: member.joinedAt?.toISOString?.(), roles: member.roles?.cache?.map?.((r) => r.id) || [], isOwner: member.guild?.ownerId === member.id } : {};
      }
      case 'discord.user.info': {
        const user = args.user || ctx?.user || ctx?.message?.author;
        return user ? { username: user.username, id: user.id, bot: !!user.bot, createdAt: user.createdAt?.toISOString?.() } : {};
      }
      case 'discord.member.kick': { const m = memberOf(ctx, args); await m?.kick?.(str(args.reason)); return {}; }
      case 'discord.member.ban': { const m = memberOf(ctx, args); await m?.ban?.({ reason: str(args.reason), deleteMessageSeconds: Math.max(0, num(args.deleteDays)) * 86400 }); return {}; }
      case 'discord.member.timeout': { const m = memberOf(ctx, args); await m?.timeout?.(Math.max(1, num(args.minutes, 10)) * 60000, str(args.reason)); return {}; }
      case 'discord.role.add': { const m = memberOf(ctx, args); await m?.roles?.add?.(args.role || str(args.roleId)); return {}; }
      case 'discord.role.remove': { const m = memberOf(ctx, args); await m?.roles?.remove?.(args.role || str(args.roleId)); return {}; }
      case 'discord.role.create': { const g = guildOf(ctx, args.guild); const role = await g?.roles?.create?.({ name: str(args.name || 'Role'), color: str(args.color || '#6366f1'), permissions: arr(args.permissions) }); return { role }; }
      case 'discord.channel.create': { const g = guildOf(ctx, args.guild); const channel = await g?.channels?.create?.({ name: str(args.name || 'channel'), type: channelType(args.type, deps), parent: args.parentId || undefined }); return { channel }; }
      case 'discord.channel.delete': { await (args.channel || channelOf(ctx))?.delete?.(); return {}; }
      case 'discord.thread.create': { const ch = channelOf(ctx, args.channel); const thread = await ch?.threads?.create?.({ name: str(args.name || 'Thread'), private: !!args.private }); return { thread }; }
      case 'discord.invite.create': { const ch = channelOf(ctx, args.channel); const invite = await ch?.createInvite?.({ maxAge: num(args.maxAge, 86400), maxUses: num(args.maxUses, 0), unique: !!args.unique }); return { url: invite?.url }; }
      case 'discord.audit.logs': { const g = guildOf(ctx, args.guild); const logs = await g?.fetchAuditLogs?.({ limit: Math.min(50, num(args.limit, 10)) }); return { entries: logs?.entries?.map?.((e) => ({ action: e.action, targetId: e.targetId, executorId: e.executorId })) || [] }; }
      case 'discord.welcome': {
        const member = memberOf(ctx, args);
        const id = str(args.channelId || 'WELCOME_CHANNEL_ID');
        const channel = channelOf(ctx, process.env[id] || id);
        await channel?.send?.(interpolate(args.message || 'Welcome {user}!', { user: member?.user?.username, guild: member?.guild?.name }));
        return {};
      }
      case 'discord.reactionRole': {
        const roleId = str(args.roleId || process.env.REACTION_ROLE_ID);
        if (roleId && ctx?.user && ctx?.reaction?.message?.guild) {
          const member = await ctx.reaction.message.guild.members.fetch(ctx.user.id);
          await member.roles.add(roleId);
        }
        return {};
      }
      case 'discord.ticket.create': {
        const interaction = interactionOf(ctx, args);
        const guild = interaction?.guild;
        if (!guild) throw new Error('Tickets require a guild interaction');
        const channel = await guild.channels.create({
          name: `ticket-${interaction.user.username}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 90),
          parent: args.categoryId || undefined,
          permissionOverwrites: [
            { id: guild.id, deny: ['ViewChannel'] },
            { id: interaction.user.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
            ...(args.staffRoleId ? [{ id: str(args.staffRoleId), allow: ['ViewChannel', 'SendMessages'] }] : []),
          ],
        });
        await channel.send(str(args.welcome || 'A staff member will be with you shortly.'));
        return { channel };
      }
      case 'discord.permissions.check': {
        const member = memberOf(ctx, args);
        return { allowed: !!member?.permissions?.has?.(str(args.permission)) };
      }
      case 'logic.delay': await sleep(num(args.ms, 1000)); return {};
      case 'logic.log': console.log('[flow]', args.message ?? args.value ?? ''); return {};
      case 'logic.assert': if (!args.condition) throw new Error(str(args.message || 'Assertion failed')); return {};
      case 'logic.throw': throw new Error(str(args.message || 'Flow error'));
      case 'logic.stop': return { stopped: true };
      case 'logic.breakpoint': if (bool(args.enabled, true)) console.log(`[flow:breakpoint] ${str(args.label || 'breakpoint')}`, ctx?.scriptId); return {};
      case 'command.option': {
        const value = ctx?.interaction?.options?.get?.(str(args.name)) ?? args.fallback;
        return { value };
      }
      case 'command.permission': {
        const member = memberOf(ctx, args);
        const permissions = arr(args.permission).length ? arr(args.permission) : [str(args.permission || 'ManageGuild')];
        return { allowed: permissions.every((p) => !!member?.permissions?.has?.(p)) };
      }
      case 'command.cooldown': {
        const scope = str(args.scope || 'user');
        const key = `${ctx?.scriptId || 'flow'}:${scope}:${scope === 'guild' ? ctx?.guild?.id : scope === 'global' ? '*' : (ctx?.user?.id || ctx?.interaction?.user?.id || 'anon')}:${str(args.key || 'default')}`;
        const until = cooldowns.get(key) || 0;
        const now = Date.now();
        if (until > now) return { allowed: false, remaining: Math.ceil((until - now) / 1000) };
        cooldowns.set(key, now + Math.max(0, num(args.seconds, 5)) * 1000);
        return { allowed: true, remaining: 0 };
      }
      case 'data.text': return { value: str(args.value) };
      case 'data.number': return { value: num(args.value) };
      case 'data.boolean': return { value: !!args.value };
      case 'data.json': return { value: args.value ?? null };
      case 'data.template': {
        const values = { ...globals, ...obj(args.vars) };
        for (const [key, value] of Object.entries(args)) if (key !== 'template') values[key] = value;
        return { value: interpolate(args.template, values) };
      }
      case 'data.array': return { value: arr(args.items) };
      case 'data.object': return { value: obj(args.value) };
      case 'data.map': return { value: { ...obj(args.entries), ...obj(args.value) } };
      case 'data.set': return { value: [...new Set(arr(args.items ?? args.value))] };
      case 'data.arrayOp': {
        const list = arr(args.input);
        const op = str(args.operation);
        const rawArgument = typeof args.argument === 'string' ? args.argument : '';
        const equals = rawArgument.includes('=') ? rawArgument.split('=') : null;
        const path = str(args.path || (equals ? equals[0].trim() : (['map', 'filter', 'find', 'findIndex'].includes(op) && typeof args.argument === 'string' && args.argument && !/^\d+$/.test(args.argument) ? args.argument : '')));
        const pick = (entry) => (path ? getPath(entry, path) : entry);
        const expected = args.value !== undefined ? args.value : equals ? equals.slice(1).join('=') : undefined;
        const matches = (entry) => {
          const actual = pick(entry);
          if (expected !== undefined) return actual === expected || String(actual) === String(expected);
          return !!actual || actual === 0 || actual === false || actual === '';
        };
        if (op === 'create') return { value: arr(args.input).length ? arr(args.input) : arr(args.argument), length: arr(args.input).length };
        if (op === 'get') { const index = num(args.start ?? args.argument); return { value: list[index] ?? null, length: list.length }; }
        if (op === 'set') { const next = [...list]; next[num(args.start ?? args.argument)] = args.value; return { value: next, length: next.length }; }
        if (op === 'append' || op === 'push') { const next = [...list, ...(Array.isArray(args.argument) ? args.argument : [args.argument])]; return { value: next, length: next.length }; }
        if (op === 'remove') {
          const next = typeof args.argument === 'number' || /^\d+$/.test(rawArgument)
            ? list.filter((_, index) => index !== num(args.argument))
            : list.filter((entry) => !matches(entry));
          return { value: next, length: next.length };
        }
        if (op === 'insert') { const next = [...list]; next.splice(Math.max(0, num(args.start, 0)), 0, args.value ?? args.argument); return { value: next, length: next.length }; }
        if (op === 'find') return { value: list.find(matches) ?? null, length: list.length };
        if (op === 'findIndex') return { value: list.findIndex(matches), length: list.length };
        if (op === 'filter') { const next = list.filter(matches); return { value: next, length: next.length }; }
        if (op === 'map') { const next = list.map((entry) => pick(entry)); return { value: next, length: next.length }; }
        if (op === 'reduce') return { value: list.reduce((sum, entry) => sum + num(pick(entry)), num(args.value, 0)), length: list.length };
        if (op === 'sort') { const next = sortRows(list, str(args.argument || args.path)); return { value: next, length: next.length }; }
        if (op === 'reverse') { const next = [...list].reverse(); return { value: next, length: next.length }; }
        if (op === 'shuffle') {
          const next = [...list];
          for (let i = next.length - 1; i > 0; i -= 1) { const j = Math.floor(Math.random() * (i + 1)); [next[i], next[j]] = [next[j], next[i]]; }
          return { value: next, length: next.length };
        }
        if (op === 'random') return { value: list.length ? list[Math.floor(Math.random() * list.length)] : null, length: list.length };
        if (op === 'contains' || op === 'includes') return { value: list.some((entry) => matches(entry)), length: list.length };
        if (op === 'length') return { value: list.length, length: list.length };
        if (op === 'slice') { const next = list.slice(num(args.start, 0), num(args.end) || undefined); return { value: next, length: next.length }; }
        if (op === 'merge' || op === 'concat') { const next = [...list, ...arr(args.argument)]; return { value: next, length: next.length }; }
        if (op === 'unique') { const next = [...new Set(list)]; return { value: next, length: next.length }; }
        return { value: list, length: list.length };
      }
      case 'data.stringOp': {
        const input = args.input === undefined || args.input === null ? '' : typeof args.input === 'object' ? JSON.stringify(args.input) : String(args.input);
        const a = args.a === undefined || args.a === null ? '' : String(args.a);
        const b = args.b === undefined || args.b === null ? '' : String(args.b);
        const op = str(args.operation);
        let value = input;
        if (op === 'concat') value = input + a + b;
        else if (op === 'template') {
          const values = { ...globals, input, a, b, ...obj(args.vars) };
          value = interpolate(input, values);
        } else if (op === 'uppercase' || op === 'toUpperCase') value = input.toUpperCase();
        else if (op === 'lowercase' || op === 'toLowerCase') value = input.toLowerCase();
        else if (op === 'trim') value = input.trim();
        else if (op === 'split') value = input.split(a || '\n');
        else if (op === 'join') value = arr(args.input).join(a || ',');
        else if (op === 'replace') value = input.replace(a, b);
        else if (op === 'replaceAll') value = input.split(a).join(b);
        else if (op === 'contains' || op === 'includes') value = input.includes(a);
        else if (op === 'startsWith') value = input.startsWith(a);
        else if (op === 'endsWith') value = input.endsWith(a);
        else if (op === 'substring' || op === 'slice') value = input.slice(num(a, 0), b === '' ? undefined : num(b));
        else if (op === 'charAt') value = input.charAt(num(args.amount, 0));
        else if (op === 'length') value = input.length;
        else if (op === 'padStart') value = input.padStart(num(args.amount, 0), a || ' ');
        else if (op === 'padEnd') value = input.padEnd(num(args.amount, 0), a || ' ');
        else if (op === 'repeat') value = input.repeat(Math.max(0, num(args.amount, 1)));
        else if (op === 'regexMatch') {
          try { const match = input.match(new RegExp(a, str(args.flags || 'g'))); value = match ? [...match] : null; }
          catch (error) { throw new Error(`Invalid regular expression: ${error.message}`); }
        } else if (op === 'regexReplace') {
          try { value = input.replace(new RegExp(a, str(args.flags || 'g')), b); }
          catch (error) { throw new Error(`Invalid regular expression: ${error.message}`); }
        } else if (op === 'toString') value = input;
        return { value, length: typeof value === 'string' ? value.length : arr(value).length };
      }
      case 'data.math': {
        const a = num(args.a), b = num(args.b), c = num(args.c), op = str(args.operation);
        let result;
        if (op === 'add') result = a + b;
        else if (op === 'subtract') result = a - b;
        else if (op === 'multiply') result = a * b;
        else if (op === 'divide') result = b === 0 ? 0 : a / b;
        else if (op === 'modulo') result = b === 0 ? 0 : a % b;
        else if (op === 'power') result = a ** b;
        else if (op === 'sqrt') result = a < 0 ? NaN : Math.sqrt(a);
        else if (op === 'round') { const precision = Math.max(0, Math.min(12, num(c, 0))); const factor = 10 ** precision; result = Math.round(a * factor) / factor; }
        else if (op === 'floor') result = Math.floor(a);
        else if (op === 'ceil') result = Math.ceil(a);
        else if (op === 'abs') result = Math.abs(a);
        else if (op === 'min') result = Math.min(a, b);
        else if (op === 'max') result = Math.max(a, b);
        else if (op === 'clamp') result = Math.min(Math.max(a, Math.min(b, c)), Math.max(b, c));
        else if (op === 'random') result = Math.random() * (b - a) + a;
        else if (op === 'randomInt') result = Math.floor(Math.random() * (Math.max(a, b) - Math.min(a, b) + 1)) + Math.min(a, b);
        else if (op === 'percentage') result = b === 0 ? 0 : (a / b) * 100;
        else result = a;
        return { value: Number.isFinite(result) ? result : 0 };
      }
      case 'data.compare': {
        const a = args.a, b = args.b, op = str(args.operator, '==');
        const result = op === '==' ? a == b : op === '!=' ? a != b : op === '===' ? a === b : op === '!==' ? a !== b
          : op === '>' ? a > b : op === '>=' ? a >= b : op === '<' ? a < b : op === '<=' ? a <= b
            : op === 'includes' || op === 'contains' ? arr(a).includes(b) || str(a).includes(str(b))
              : op.includes('tartsWith') ? str(a).startsWith(str(b)) : str(a).endsWith(str(b));
        return { value: !!result };
      }
      case 'logic.op': {
        const op = str(args.operator || '==');
        const a = args.a, b = args.b;
        const isEmpty = (value) => value === undefined || value === null || value === ''
          || (Array.isArray(value) && value.length === 0)
          || (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0);
        let result;
        if (op === 'and') result = !!a && !!b;
        else if (op === 'or') result = !!a || !!b;
        else if (op === 'not') result = !a;
        else if (op === 'xor') result = !!a !== !!b;
        else if (op === 'isNull') result = a === null;
        else if (op === 'isUndefined') result = a === undefined;
        else if (op === 'isEmpty') result = isEmpty(a);
        else if (op === 'exists') result = a !== undefined && a !== null;
        else if (op === 'typeEquals') result = jsType(a) === str(args.compareType || 'string');
        else if (op === '==') result = a == b;
        else if (op === '!=') result = a != b;
        else if (op === '===') result = a === b;
        else if (op === '!==') result = a !== b;
        else if (op === '>') result = a > b;
        else if (op === '>=') result = a >= b;
        else if (op === '<') result = a < b;
        else if (op === '<=') result = a <= b;
        else if (op === 'contains') result = arr(a).includes(b) || str(a).includes(str(b));
        else if (op === 'notContains') result = !(arr(a).includes(b) || str(a).includes(str(b)));
        else if (op === 'startsWith') result = str(a).startsWith(str(b));
        else if (op === 'endsWith') result = str(a).endsWith(str(b));
        else result = false;
        return { value: !!result, type: jsType(a) };
      }
      case 'data.random': return { value: bool(args.integer, true) ? Math.floor(Math.random() * (num(args.max, 100) - num(args.min, 1) + 1)) + num(args.min, 1) : Math.random() * (num(args.max, 1) - num(args.min, 0)) + num(args.min, 0) };
      case 'data.date': {
        const op = str(args.operation, 'now');
        const raw = args.input === undefined || args.input === null || args.input === '' || args.input === 'now' ? Date.now() : args.input;
        let date = raw instanceof Date ? new Date(raw.getTime()) : /^\d+$/.test(String(raw)) ? new Date(Number(raw)) : new Date(str(raw));
        if (Number.isNaN(date.getTime())) date = new Date();
        if (op === 'now') return { value: new Date().toISOString(), timestamp: Date.now() };
        if (op === 'format') return { value: formatDate(date, str(args.format || 'iso'), str(args.timezone)), timestamp: date.getTime() };
        if (op === 'parse') return { value: date.toISOString(), timestamp: date.getTime() };
        if (op === 'add') { date = addTime(date, num(args.amount), str(args.unit || 'days')); return { value: date.toISOString(), timestamp: date.getTime() }; }
        if (op === 'subtract') { date = addTime(date, -num(args.amount), str(args.unit || 'days')); return { value: date.toISOString(), timestamp: date.getTime() }; }
        if (op === 'difference') { const other = new Date(str(args.amount || args.input)); const diff = Math.abs(date.getTime() - other.getTime()); return { value: diff, timestamp: diff }; }
        if (op === 'unix') return { value: Math.floor(date.getTime() / 1000), timestamp: date.getTime() };
        if (op === 'discord') return { value: `<t:${Math.floor(date.getTime() / 1000)}:${str(args.format || 'R')}>`, timestamp: date.getTime() };
        if (op === 'startOf' || op === 'endOf') {
          const unit = str(args.unit || 'days');
          const d = new Date(date.getTime());
          if (unit === 'years') { d.setMonth(0, 1); d.setHours(0, 0, 0, 0); if (op === 'endOf') d.setFullYear(d.getFullYear() + 1, 0, 1); }
          else if (unit === 'months') { d.setDate(1); d.setHours(0, 0, 0, 0); if (op === 'endOf') d.setMonth(d.getMonth() + 1, 1); }
          else if (unit === 'weeks') { const day = d.getDay(); d.setDate(d.getDate() - day); d.setHours(0, 0, 0, 0); if (op === 'endOf') d.setDate(d.getDate() + 7); }
          else { d.setHours(0, 0, 0, 0); if (op === 'endOf') d.setDate(d.getDate() + 1); }
          return { value: d.toISOString(), timestamp: d.getTime() };
        }
        return { value: date.getTime(), timestamp: date.getTime() };
      }
      case 'data.jsonOp':
      case 'data.objectOp': {
        const op = str(args.operation, 'parse');
        const input = args.input;
        if (op === 'stringify') return { value: JSON.stringify(input), found: input !== undefined };
        if (op === 'parse') { try { return { value: typeof input === 'string' ? JSON.parse(input) : input, found: true }; } catch { return { value: null, found: false }; } }
        if (op === 'validate') { try { JSON.parse(str(input)); return { value: true, found: true }; } catch { return { value: false, found: false }; } }
        if (op === 'create') return { value: args.value !== undefined ? obj(args.value) : obj(input), found: true };
        if (op === 'clone') return { value: JSON.parse(JSON.stringify(input ?? {})), found: true };
        if (op === 'keys') return { value: Object.keys(obj(input)), found: true };
        if (op === 'values') return { value: Object.values(obj(input)), found: true };
        if (op === 'entries') return { value: Object.entries(obj(input)), found: true };
        if (op === 'merge') return { value: { ...obj(input), ...obj(args.merge ?? args.value) }, found: true };
        if (op === 'delete') { const copy = JSON.parse(JSON.stringify(input ?? {})); const found = deletePath(copy, str(args.path)); return { value: copy, found }; }
        if (op === 'set') { const copy = JSON.parse(JSON.stringify(input ?? {})); setPath(copy, str(args.path), args.value); return { value: copy, found: true }; }
        if (op === 'has') return { value: hasPath(input, str(args.path)), found: hasPath(input, str(args.path)) };
        const found = hasPath(input, str(args.path) || '');
        return { value: getPath(input, str(args.path)) ?? null, found };
      }
      case 'data.getProperty': {
        const object = args.object !== undefined ? args.object : args.input;
        const path = args.path !== undefined && args.path !== '' ? str(args.path) : str(args.property || '');
        const fallback = args.fallback;
        const raw = path ? getPath(object, path, { ...args, ...globals }) : object;
        const found = path ? hasPath(object, path) : object !== undefined;
        const value = raw === undefined && fallback !== undefined ? fallback : raw;
        const destructure = arr(args.destructure).map((entry) => (typeof entry === 'string' ? entry : entry?.path)).filter(Boolean);
        const destructured = {};
        for (const entry of destructure) {
          const property = str(entry).replace(/^\{|\}$/g, '');
          const name = property.split('.').pop().replace(/[^\w$]/g, '_');
          destructured[name] = getPath(object, property) ?? null;
        }
        return {
          value: value ?? null, found, isNull: value === null,
          isUndefined: value === undefined, type: jsType(value), destructured,
        };
      }
      case 'data.setProperty': {
        const copy = typeof args.object === 'object' && args.object !== null ? JSON.parse(JSON.stringify(args.object)) : {};
        setPath(copy, str(args.path), args.value, bool(args.create, true));
        return { object: copy };
      }
      case 'data.deleteProperty': {
        const copy = typeof args.object === 'object' && args.object !== null ? JSON.parse(JSON.stringify(args.object)) : {};
        const deleted = deletePath(copy, str(args.path));
        return { object: copy, deleted };
      }
      case 'data.regex': {
        const input = str(args.input);
        let re;
        try { re = new RegExp(str(args.pattern), str(args.flags, 'g')); } catch { return { value: null }; }
        if (args.replacement !== undefined) return { value: input.replace(re, str(args.replacement)) };
        const match = input.match(re);
        return { value: match ? [...match] : null };
      }
      case 'data.env': return { value: process.env[str(args.name)] ?? str(args.fallback) };
      case 'data.coalesce': return { value: [args.a, args.b, args.c].find((v) => v !== undefined && v !== null && v !== '') ?? null };
      case 'data.convert': {
        const to = str(args.to);
        if (to === 'number') return { value: num(args.input) };
        if (to === 'boolean') return { value: !!args.input && args.input !== 'false' };
        if (to === 'json') { try { return { value: typeof args.input === 'string' ? JSON.parse(args.input) : args.input }; } catch { return { value: null }; } }
        return { value: args.input === undefined || args.input === null ? '' : typeof args.input === 'string' ? args.input : JSON.stringify(args.input) };
      }
      case 'data.validate': {
        const value = args.input;
        const kind = str(args.kind, 'string');
        let valid = value !== undefined && value !== null;
        if (kind === 'email') valid = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(str(value));
        if (kind === 'url') { try { new URL(str(value)); } catch { valid = false; } }
        if (kind === 'discordId') valid = /^\d{15,25}$/.test(str(value));
        if (kind === 'number') valid = Number.isFinite(Number(value));
        if (kind === 'string') valid = str(value).length >= num(args.minLength, 0);
        if (kind === 'json') { try { JSON.parse(str(value)); valid = true; } catch { valid = typeof value === 'object'; } }
        return { valid: !!valid, value };
      }
      case 'data.cache': {
        const key = str(args.key || 'key');
        const now = Date.now();
        const hit = caches.get(key);
        if (hit && hit.until > now) return { value: hit.value };
        caches.set(key, { value: args.value, until: now + Math.max(1, num(args.ttlSeconds, 60)) * 1000 });
        return { value: args.value };
      }
      case 'data.varGet': {
        const scope = str(args.scope || 'flow');
        const value = await variableGet(ctx, str(args.name), scope, args.fallback);
        return { value, found: value !== undefined && value !== null };
      }
      case 'data.varSet': {
        const scope = str(args.scope || 'flow');
        const name = str(args.name);
        const previous = await variableGet(ctx, name, scope, undefined);
        await variableSet(ctx, name, scope, args.value);
        return { value: args.value, oldValue: previous };
      }
      case 'data.varDelete': {
        return { deleted: await variableDelete(ctx, str(args.name), str(args.scope || 'flow')) };
      }
      case 'data.varInc': {
        const name = str(args.name);
        const scope = str(args.scope || 'persistent');
        const current = num(await variableGet(ctx, name, scope, 0));
        const next = current + num(args.amount, 1);
        await variableSet(ctx, name, scope, next);
        return { value: next };
      }
      case 'script.useFromMain': {
        const value = globals[str(args.name)];
        if (value === undefined && str(args.kind) === 'function') return { value: functions[str(args.name)] };
        return { value };
      }
      case 'script.import': return { value: str(args.scriptId) };
      case 'script.callFunction': return await callFunction(ctx, str(args.name), args);
      case 'script.defineFunction': {
        const params = str(args.params || '').split(',').map((p) => p.trim()).filter(Boolean);
        try {
          const fn = new Function(...params, `return (async () => { ${str(args.body)} })();`);
          functions[str(args.name)] = async (callArgs = {}) => {
            const values = params.map((p) => callArgs?.[p] ?? globals[p]);
            return fn(...values);
          };
        } catch (error) {
          throw new Error(`Could not compile function ${str(args.name)}: ${error.message}`);
        }
        return { function: functions[str(args.name)] };
      }
      case 'script.custom': {
        try {
          const fn = new Function('args', 'ctx', 'runtime', `return (async () => { ${str(args.code)} })();`);
          return { result: await fn(args.args, ctx, { op, globals, functions, db }) };
        } catch (error) {
          throw new Error(`Custom JavaScript failed: ${error.message}`);
        }
      }
      case 'db.connect': { await dbInit(); return { database: db }; }
      case 'db.schema': {
        await dbInit();
        if (db.backend === 'sqlite') {
          await db.connection.query(`CREATE TABLE IF NOT EXISTS ${str(args.name || 'flow_model').replace(/[^a-z0-9_]/gi, '_')} (id TEXT PRIMARY KEY, data TEXT, created_at TEXT)`);
        } else if (db.backend === 'mongodb' && db.collection) {
          await db.collection.createIndex({ collection: 1, key: 1 }, { unique: true }).catch(() => {});
        }
        return {};
      }
      case 'db.set': { const value = await dbSet(args.collection, args.key, args.value); return { value }; }
      case 'db.get': { const value = await dbGet(args.collection, args.key); return { value, found: value !== undefined }; }
      case 'db.delete': return { deleted: await dbDelete(args.collection, args.key) };
      case 'db.query':
      case 'db.find': {
        const all = (await dbAll(args.collection)).map((row) => (row && typeof row.value === 'object' && row.value !== null && !Array.isArray(row.value) ? { ...row.value, key: row.key } : row));
        const filtered = filterRows(all, args.filter);
        const sorted = sortRows(filtered, str(args.sort || ''));
        const skip = Math.max(0, num(args.skip, 0));
        const limit = Math.max(1, num(args.limit, 50));
        const rows = sorted.slice(skip, skip + limit);
        return { rows, count: rows.length, total: filtered.length };
      }
      case 'db.update': {
        const current = await dbGet(args.collection, args.key);
        if (current === undefined && !bool(args.create, false)) return { value: null, found: false };
        const next = { ...(current && typeof current === 'object' ? current : {}), ...obj(args.patch) };
        await dbSet(args.collection, args.key, next);
        return { value: next, found: true };
      }
      case 'db.exists': return { exists: (await dbGet(args.collection, args.key)) !== undefined };
      case 'db.count': {
        const all = (await dbAll(args.collection)).map((row) => (row && typeof row.value === 'object' && row.value !== null && !Array.isArray(row.value) ? { ...row.value, key: row.key } : row));
        return { count: filterRows(all, args.filter).length };
      }
      case 'db.inc': {
        const current = await dbGet(args.collection, args.key);
        const record = current && typeof current === 'object' ? { ...current } : {};
        const field = str(args.field || 'value');
        const value = num(getPath(record, field), 0) + num(args.amount, 1);
        setPath(record, field, value);
        await dbSet(args.collection, args.key, record);
        return { value, record };
      }
      case 'db.sqlQuery': {
        await dbInit();
        if (db.backend !== 'sqlite') throw new Error('Parameterized Query is only available on the SQLite backend');
        const sql = str(args.sql).trim();
        if (!/^(SELECT|INSERT|UPDATE|DELETE|WITH)\b/i.test(sql)) throw new Error('Only SELECT/INSERT/UPDATE/DELETE/WITH statements are allowed');
        const [result] = await db.connection.query(sql, { replacements: arr(args.params) });
        const rows = Array.isArray(result) ? result : [];
        return { rows, count: rows.length };
      }
      case 'db.schemaInfo': {
        const name = str(args.name || 'model').replace(/[^a-z0-9_]/gi, '_');
        const columns = arr(args.columns).map((column) => ({
          name: str(column.name).replace(/[^a-z0-9_]/gi, '_') || 'column',
          type: str(column.type || 'string').toLowerCase(),
          primary: !!column.primary,
          nullable: column.nullable !== false,
        }));
        const sqlType = (type) => (type === 'number' || type === 'integer' ? 'INTEGER' : type === 'boolean' ? 'INTEGER' : type === 'date' ? 'TEXT' : type === 'json' ? 'TEXT' : 'TEXT');
        const ddl = `CREATE TABLE IF NOT EXISTS ${name} (\n${columns.map((column) => `  ${column.name} ${sqlType(column.type)}${column.primary ? ' PRIMARY KEY' : ''}${column.nullable || column.primary ? '' : ' NOT NULL'}`).join(',\n')}\n);`;
        return { schema: { name, columns }, ddl };
      }
      case 'db.aggregate': return { rows: filterRows(await dbAll(args.collection), args.filter || null) };
      case 'db.transaction': {
        const results = [];
        for (const operation of arr(args.operations)) {
          if (operation && operation.op) results.push(await op(ctx, operation.op, operation.args || {}));
        }
        return { result: results };
      }
      case 'db.inspect': { const rows = (await dbAll(args.collection)).slice(0, Math.max(1, num(args.limit, 10))); return { rows }; }
      case 'ai.chat':
      case 'ai.json':
      case 'ai.tools': {
        const ai = await openaiClient(args);
        const key = str(args.memoryKey || ctx?.scriptId || 'default');
        const memory = arr(args.history).length ? arr(args.history) : aiMemory.get(key) || [];
        const prompt = args.image
          ? [{ type: 'text', text: str(args.prompt) }, { type: 'image_url', image_url: { url: str(args.image) } }]
          : str(args.prompt);
        const messages = [
          ...(args.system ? [{ role: 'system', content: str(args.system) }] : []),
          ...memory,
          { role: 'user', content: prompt },
        ];
        const body = { model: str(args.model || 'gpt-4.1-mini'), messages, temperature: num(args.temperature, 0.7), max_tokens: Math.max(1, num(args.maxTokens, 800)) };
        if (name === 'ai.json') body.response_format = { type: 'json_object' };
        if (name === 'ai.tools') body.tools = arr(args.tools).map((t) => (typeof t === 'string' ? { type: 'function', function: { name: t, parameters: { type: 'object', properties: {} } } } : t));
        const completion = await ai.chat.completions.create(body);
        const message = completion.choices?.[0]?.message;
        const text = str(message?.content);
        if (args.memoryKey) {
          aiMemory.set(key, [...memory, { role: 'user', content: str(args.prompt) }, { role: 'assistant', content: text }].slice(-Math.max(2, num(args.limit, 20))));
        }
        if (name === 'ai.json') {
          try { return { value: JSON.parse(text), valid: true, raw: text }; }
          catch { return { value: null, valid: false, raw: text }; }
        }
        return { text, usage: completion.usage || null, calls: message?.tool_calls || [], model: str(completion.model || body.model) };
      }
      case 'ai.memory': {
        const key = str(args.key || 'default');
        const mode = str(args.mode || 'append');
        if (mode === 'clear') { aiMemory.delete(key); return { messages: [] }; }
        if (mode === 'read') return { messages: aiMemory.get(key) || [] };
        const list = aiMemory.get(key) || [];
        if (args.text) aiMemory.set(key, [...list, { role: 'user', content: str(args.text) }].slice(-Math.max(2, num(args.limit, 20))));
        return { messages: aiMemory.get(key) || [] };
      }
      case 'ai.embed': {
        const ai = await openaiClient(args);
        const result = await ai.embeddings.create({ model: str(args.model || 'text-embedding-3-small'), input: str(args.text) });
        return { vector: result.data?.[0]?.embedding || [] };
      }
      case 'ai.image': {
        const ai = await openaiClient(args);
        const result = await ai.images.generate({ model: str(args.model || 'gpt-image-1'), prompt: str(args.prompt), size: str(args.size || '1024x1024') });
        return { url: result.data?.[0]?.url || '', base64: result.data?.[0]?.b64_json || '' };
      }
      case 'ai.moderation': {
        const ai = await openaiClient(args);
        const result = await ai.moderations.create({ model: str(args.model || 'omni-moderation-latest'), input: str(args.input) });
        return { flagged: !!result.results?.[0]?.flagged, categories: result.results?.[0]?.categories || {} };
      }
      case 'http.request': return await httpRequest(args);
      case 'http.webhook': return { payload: ctx?.payload ?? {}, headers: ctx?.headers ?? {}, method: ctx?.method || 'POST', query: ctx?.query ?? {}, rawBody: ctx?.rawBody ?? '' };
      case 'http.websocket': {
        await assertPublicHttpUrl(str(args.url), 'WebSocket');
    const ws = new WebSocket(str(args.url));
        const message = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('WebSocket timeout')), 15000);
          ws.addEventListener('open', () => { if (args.message) ws.send(str(args.message)); });
          ws.addEventListener('message', (event) => { clearTimeout(timer); resolve(event.data); ws.close(); });
          ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WebSocket error')); });
        });
        return { message };
      }
      case 'http.paginate': {
        const items = [];
        let url = str(args.url);
        for (let page = 0; page < Math.max(1, num(args.maxPages, 10)) && url; page += 1) {
          const result = await httpRequest({ url, method: 'GET' });
          const chunk = str(args.itemsPath).split('.').reduce((v, k) => (v == null ? v : v[k]), result.body);
          items.push(...arr(chunk));
          const next = str(args.nextPath).split('.').reduce((v, k) => (v == null ? v : v[k]), result.body);
          url = next ? (String(next).startsWith('http') ? String(next) : new URL(String(next), url).toString()) : null;
        }
        return { items };
      }
      case 'music.connect': { const manager = await musicManager(args); return { manager }; }
      case 'music.join': {
        const manager = await musicManager(args);
        const guildId = guildOf(ctx, args.guild)?.id;
        const voice = args.channel || memberOf(ctx, args)?.voice?.channel;
        if (!guildId || !voice) throw new Error('Join requires a guild and voice channel');
        const player = manager.players.get(guildId) || await manager.joinVoiceChannel({ guildId, channelId: voice.id, shardId: 0, deaf: true });
        music.players.set(guildId, player);
        return { player };
      }
      case 'music.leave': {
        const manager = await musicManager(args);
        const guildId = guildOf(ctx, args)?.id;
        if (!guildId) throw new Error('Leave requires a guild');
        const player = manager.players.get(guildId);
        await player?.destroy?.();
        await manager.leaveVoiceChannel?.(guildId);
        music.players.delete(guildId);
        return {};
      }
      case 'music.search': {
        const manager = await musicManager(args);
        const node = manager.getIdealNode?.() || manager.nodes?.first?.() || [...(manager.nodes?.values?.() || [])][0];
        if (!node?.rest?.resolve) throw new Error('No healthy Lavalink node');
        let query = str(args.query);
        if (args.source && !/^https?:\/\//i.test(query) && !query.includes(':')) query = `${str(args.source)}:${query}`;
        const result = await node.rest.resolve(query);
        const tracks = arr(result?.tracks || result?.data?.tracks || (Array.isArray(result) ? result : []));
        return { tracks, track: tracks[0] || null };
      }
      case 'music.play': {
        const manager = await musicManager(args);
        const guildId = guildOf(ctx, args.guild)?.id;
        const voice = args.channel || memberOf(ctx, args)?.voice?.channel;
        if (!guildId || !voice) throw new Error('Play requires a guild and voice channel');
        const player = manager.players.get(guildId) || await manager.joinVoiceChannel({ guildId, channelId: voice.id, shardId: 0, deaf: true });
        music.players.set(guildId, player);
        const track = arr(args.track?.tracks).length ? args.track.tracks[0] : args.track?.track || args.track || args;
        if (!track) throw new Error('Play requires a track');
        const busy = !!player.track || !!player.playing || num(player.position) > 0;
        if (busy && bool(args.queue, true)) player.queue?.add?.(track);
        else await player.playTrack({ track });
        return { queue: queryTracks(player), player };
      }
      case 'music.queue':
      case 'music.queueAdd':
      case 'music.queueRemove':
      case 'music.queueClear': {
        const manager = await musicManager(args);
        const player = manager.players.get(guildOf(ctx, args)?.id);
        if (!player) return { queue: [], player: null };
        const action = name === 'music.queueAdd' ? 'add'
          : name === 'music.queueRemove' ? 'remove'
            : name === 'music.queueClear' ? 'clear' : str(args.action || 'skip');
        if (action === 'pause') await player.pause?.(true);
        else if (action === 'resume') await player.pause?.(false);
        else if (action === 'skip') await player.skip?.();
        else if (action === 'stop') { if (player.stopPlaying) await player.stopPlaying(); else await player.destroy?.(); }
        else if (action === 'shuffle') {
          if (player.queue?.shuffle) player.queue.shuffle();
          else if (Array.isArray(player.queue?.tracks)) player.queue.tracks.sort(() => Math.random() - 0.5);
        } else if (action === 'seek') await player.seekTo?.(Math.max(0, num(args.value ?? args.positionMs, 0)));
        else if (action === 'volume') await player.setGlobalVolume?.(Math.max(0, Math.min(1000, num(args.value, 100))));
        else if (action === 'loop') player.setLoop?.(str(args.value || 'track'));
        else if (action === 'clear') {
          if (player.queue?.clear) player.queue.clear();
          else if (Array.isArray(player.queue?.tracks)) player.queue.tracks.length = 0;
        } else if (action === 'add') {
          const track = args.track?.track || args.track;
          if (!track) throw new Error('Adding to the queue requires a track');
          player.queue?.add?.(track);
        } else if (action === 'remove') {
          const index = Math.max(0, num(args.index ?? args.value, 0));
          if (player.queue?.remove) player.queue.remove(index);
          else if (Array.isArray(player.queue?.tracks)) player.queue.tracks.splice(index, 1);
        }
        return { queue: queryTracks(player), player };
      }
      case 'music.current': {
        const manager = await musicManager(args);
        const player = manager.players.get(guildOf(ctx, args)?.id);
        const track = player?.track || (Array.isArray(player?.queue) ? player.queue[0] : player?.queue?.current) || null;
        const info = trackInfo(track);
        return { track, title: info.title, author: info.author, length: info.length, position: num(player?.position) };
      }
      case 'music.metadata': {
        const info = trackInfo(args.track);
        return info;
      }
      case 'music.filter': return { filter: str(args.name || 'none') };
      case 'music.events': return {};
      case 'test.mock': return { payload: args.payload || {} };
      case 'test.assert': {
        const actual = JSON.stringify(args.actual);
        const expected = JSON.stringify(args.expected);
        if (actual !== expected) throw new Error(`${str(args.message || 'assertion')} failed: expected ${expected}, got ${actual}`);
        return {};
      }
      default:
        throw new Error(`Flow runtime has no operation "${name}"`);
    }
  }

  function channelType(value, d) {
    const text = str(value || 'text').toLowerCase();
    const types = d.ChannelType || {};
    if (text === 'voice') return types.GuildVoice ?? 2;
    if (text === 'category') return types.GuildCategory ?? 4;
    if (text === 'forum') return types.GuildForum ?? 15;
    return types.GuildText ?? 0;
  }

  return {
    op,
    callFunction,
    variables,
    globals,
    functions,
    cooldowns,
    caches,
    db,
    music,
    project,
    client,
  };
}

/* The set of operations the serialized runtime actually implements. The
   compiler uses this to reject a node definition that would generate a call
   with no implementation, instead of failing later on a live Discord event. */
const RUNTIME_SOURCE = createFlowRuntime.toString();
export const RUNTIME_OPERATIONS = new Set(
  [...RUNTIME_SOURCE.matchAll(/case '([a-zA-Z0-9._]+)'/g)].map((match) => match[1]),
);
