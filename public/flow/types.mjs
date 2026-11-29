/* Cascade Flow type system — shared by the editor, compiler and MCP so a port
   connection is judged the same way everywhere.

   Types are intentionally permissive where the runtime coerces values (numbers
   and strings) and strict where mixing them would produce a broken object
   (Discord entities, execution pins). */

export const PORT_TYPES = {
  exec: { id: 'exec', label: 'Execution', color: '#f43f5e', group: 'control' },
  any: { id: 'any', label: 'Any', color: '#94a3b8', group: 'generic' },
  string: { id: 'string', label: 'String', color: '#84cc16', group: 'primitive' },
  number: { id: 'number', label: 'Number', color: '#f59e0b', group: 'primitive' },
  boolean: { id: 'boolean', label: 'Boolean', color: '#22d3ee', group: 'primitive' },
  array: { id: 'array', label: 'Array', color: '#a3e635', group: 'collection' },
  object: { id: 'object', label: 'Object', color: '#14b8a6', group: 'collection' },
  json: { id: 'json', label: 'JSON', color: '#14b8a6', group: 'collection' },
  null: { id: 'null', label: 'Null', color: '#64748b', group: 'generic' },
  date: { id: 'date', label: 'Date', color: '#fbbf24', group: 'primitive' },
  Client: { id: 'Client', label: 'Discord client', color: '#38bdf8', group: 'discord' },
  User: { id: 'User', label: 'User', color: '#60a5fa', group: 'discord' },
  GuildMember: { id: 'GuildMember', label: 'Guild member', color: '#818cf8', group: 'discord' },
  Guild: { id: 'Guild', label: 'Guild', color: '#f472b6', group: 'discord' },
  Channel: { id: 'Channel', label: 'Channel', color: '#fb923c', group: 'discord' },
  Thread: { id: 'Thread', label: 'Thread', color: '#fdba74', group: 'discord' },
  Message: { id: 'Message', label: 'Message', color: '#c084fc', group: 'discord' },
  Role: { id: 'Role', label: 'Role', color: '#e879f9', group: 'discord' },
  Interaction: { id: 'Interaction', label: 'Interaction', color: '#2dd4bf', group: 'discord' },
  VoiceState: { id: 'VoiceState', label: 'Voice state', color: '#0ea5e9', group: 'discord' },
  Embed: { id: 'Embed', label: 'Embed', color: '#fda4af', group: 'component' },
  Component: { id: 'Component', label: 'Component', color: '#22d3ee', group: 'component' },
  Modal: { id: 'Modal', label: 'Modal', color: '#67e8f9', group: 'component' },
  Database: { id: 'Database', label: 'Database', color: '#14b8a6', group: 'integration' },
  Function: { id: 'Function', label: 'Function', color: '#eab308', group: 'generic' },
  Record: { id: 'Record', label: 'Database record', color: '#2dd4bf', group: 'integration' },
  Error: { id: 'Error', label: 'Error', color: '#ef4444', group: 'control' },
};

export const COMMON_TYPES = Object.keys(PORT_TYPES);

const ALIASES = {
  str: 'string', text: 'string', bool: 'boolean', num: 'number', int: 'number',
  float: 'number', list: 'array', map: 'object', dict: 'object', record: 'object',
  member: 'GuildMember', client: 'Client', guildmember: 'GuildMember',
  voice: 'VoiceState', voicechannel: 'Channel', guildchannel: 'Channel',
  threadchannel: 'Thread', fn: 'Function', db: 'Database', error: 'Error',
};

export function normalizeType(type) {
  const raw = String(type || 'any').trim();
  if (!raw) return 'any';
  const direct = COMMON_TYPES.find((id) => id.toLowerCase() === raw.toLowerCase());
  if (direct) return direct;
  return ALIASES[raw.toLowerCase()] || raw;
}

export function typeInfo(type) {
  const id = normalizeType(type);
  return PORT_TYPES[id] || { id, label: id, color: '#94a3b8', group: 'custom' };
}

export function typeLabel(type) {
  return typeInfo(type).label;
}

export function typeColor(type) {
  return typeInfo(type).color;
}

const EXEC_TYPES = new Set(['exec']);

/** Types that can be treated as generic JSON containers. */
const JSON_TYPES = new Set(['json', 'object', 'array']);

/** Discord entities that share enough shape to pass through generic access. */
const DISCORD_GROUPS = [
  new Set(['Channel', 'Thread', 'VoiceState']),
  new Set(['User', 'GuildMember']),
];

function sameGroup(a, b) {
  return DISCORD_GROUPS.some((group) => group.has(a) && group.has(b));
}

/**
 * Decide whether a value produced by `from` may be plugged into `to`.
 * Returns `{ ok, reason, suggestion }` instead of a bare boolean so the editor
 * can explain a rejected drag instead of silently refusing it.
 */
export function canConnect(fromType, toType) {
  const from = normalizeType(fromType);
  const to = normalizeType(toType);
  if (from === to) return { ok: true, reason: '' };
  const fromExec = EXEC_TYPES.has(from);
  const toExec = EXEC_TYPES.has(to);
  if (fromExec || toExec) {
    return {
      ok: fromExec === toExec,
      reason: fromExec === toExec ? '' : 'Execution pins only connect to execution pins.',
      suggestion: fromExec === toExec ? '' : 'Remove the execution connection or use a data output instead.',
    };
  }
  if (from === 'any' || to === 'any') return { ok: true, reason: '' };
  // JSON/object/array inputs are containers: they accept any payload and the
  // runtime passes builders and Discord objects through unchanged.
  if (JSON_TYPES.has(to)) return { ok: true, reason: '' };
  if (from === 'json') return { ok: true, reason: 'JSON is untyped at compile time; the runtime value must match the input.' };
  if (from === 'null' || to === 'null') return { ok: true, reason: '' };
  if (from === 'string' && to === 'number') return { ok: true, reason: 'The number will be parsed when the graph runs.' };
  if (from === 'number' && to === 'string') return { ok: true, reason: 'The number will be converted to text.' };
  if (JSON_TYPES.has(from) && JSON_TYPES.has(to)) return { ok: true, reason: '' };
  if (from === 'object' && to === 'Record') return { ok: true, reason: '' };
  if (sameGroup(from, to)) return { ok: true, reason: 'These Discord objects share a compatible shape.' };
  if (to === 'Record' && JSON_TYPES.has(from)) return { ok: true, reason: '' };
  return {
    ok: false,
    reason: `A ${typeLabel(from)} output cannot feed a ${typeLabel(to)} input.`,
    suggestion: suggestConversion(from, to),
  };
}

export function isCompatible(fromType, toType) {
  return canConnect(fromType, toType).ok;
}

export function suggestConversion(fromType, toType) {
  const from = normalizeType(fromType);
  const to = normalizeType(toType);
  if (from === 'string' || to === 'string' || to === 'number' || to === 'json' || to === 'object' || to === 'array' || to === 'boolean') {
    return `Insert a “Convert Type” node set to ${typeLabel(to)}.`;
  }
  if (to === 'Message' || to === 'Channel' || to === 'User' || to === 'Guild' || to === 'Role' || to === 'GuildMember') {
    return `Insert a “Fetch …” node for this ${typeLabel(to)}, or use “Get Property” to pull the id and fetch it.`;
  }
  return `Insert a conversion node or connect a ${typeLabel(to)} output.`;
}

/** Infer a port type from a runtime literal (used for inline values). */
export function typeOfValue(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'any';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'date';
  switch (typeof value) {
    case 'string': return 'string';
    case 'number': return 'number';
    case 'boolean': return 'boolean';
    case 'object': return 'object';
    case 'function': return 'Function';
    default: return 'any';
  }
}

/** Common properties per Discord type, used for inspector autocomplete and the
 *  universal Get Property node. Keep these paths valid for discord.js v14. */
export const KNOWN_PROPERTIES = {
  Client: ['user', 'user.id', 'user.username', 'user.displayName', 'user.avatarURL()', 'uptime', 'ws.ping', 'guilds.cache.size', 'channels.cache.size', 'application.id', 'application.name', 'readyAt'],
  User: ['id', 'username', 'displayName', 'globalName', 'discriminator', 'bot', 'system', 'avatar', 'avatarURL()', 'displayAvatarURL()', 'bannerURL()', 'createdAt', 'createdTimestamp'],
  GuildMember: ['id', 'user', 'user.username', 'displayName', 'nickname', 'joinedAt', 'joinedTimestamp', 'premiumSince', 'guild', 'guild.id', 'guild.name', 'roles.cache.size', 'roles.cache', 'permissions', 'voice.channelId', 'voice.channel', 'communicationDisabledUntil', 'pending'],
  Guild: ['id', 'name', 'icon', 'iconURL()', 'bannerURL()', 'ownerId', 'memberCount', 'createdAt', 'createdTimestamp', 'roles.cache', 'channels.cache', 'members.cache', 'preferredLocale', 'verificationLevel', 'premiumTier', 'description'],
  Channel: ['id', 'name', 'type', 'parentId', 'guildId', 'position', 'topic', 'nsfw', 'rateLimitPerUser', 'guild', 'permissions', 'createdAt', 'isTextBased()', 'isVoiceBased()', 'isThread()'],
  Thread: ['id', 'name', 'type', 'parentId', 'guildId', 'ownerId', 'archived', 'locked', 'memberCount', 'messageCount', 'createdAt', 'parent'],
  Message: ['id', 'content', 'author', 'author.id', 'author.username', 'author.bot', 'member', 'channel', 'channel.id', 'guild', 'guild.id', 'createdAt', 'createdTimestamp', 'editedAt', 'pinned', 'tts', 'attachments.size', 'embeds', 'components', 'reactions.cache.size', 'reference', 'url'],
  Role: ['id', 'name', 'color', 'hexColor', 'position', 'permissions', 'managed', 'mentionable', 'hoist', 'guild', 'createdAt'],
  Interaction: ['id', 'type', 'commandName', 'customId', 'user', 'user.id', 'user.username', 'member', 'member.displayName', 'guild', 'guild.id', 'channel', 'channel.id', 'channel.name', 'createdAt', 'replied', 'deferred', 'ephemeral', 'locale', 'guildLocale'],
  VoiceState: ['guild', 'channel', 'channelId', 'member', 'sessionId', 'serverMute', 'serverDeaf', 'selfMute', 'selfDeaf', 'streaming', 'selfVideo', 'suppress'],
  Embed: ['title', 'description', 'url', 'color', 'fields', 'footer', 'image', 'thumbnail', 'timestamp'],
  Component: ['type', 'customId', 'label', 'style', 'disabled', 'options', 'components'],
  Modal: ['title', 'customId', 'components'],
  MessageComponentInteraction: ['customId', 'values', 'componentType', 'message'],
};

export function knownPropertiesFor(type) {
  const id = normalizeType(type);
  if (KNOWN_PROPERTIES[id]) return KNOWN_PROPERTIES[id];
  // A generic JSON/any value may still come from a Discord object; offer a
  // merged shortlist so autocomplete is useful rather than empty.
  if (id === 'any' || id === 'json' || id === 'object') {
    return ['id', 'name', 'username', 'content', 'value', 'data', 'result', 'error', 'message'];
  }
  return [];
}
