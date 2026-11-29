/* Cascade Flow core overhaul nodes.
 *
 * Every node here maps to a real runtime operation in src/flow/runtime.js.
 * The file is browser-safe; the compiler and editor import the same array.
 * Nodes carry documentation metadata (aliases, permissions, examples, errors)
 * so the in-editor docs panel is generated from the authoritative definitions.
 */

const COLORS = {
  Bot: '#0ea5e9', Events: '#38bdf8', Commands: '#f472b6', Messages: '#a78bfa',
  Components: '#22d3ee', Guild: '#f59e0b', Logic: '#e11d48', Data: '#84cc16',
  Variables: '#facc15', Strings: '#a3e635', Math: '#fbbf24', Arrays: '#4ade80',
  Objects: '#2dd4bf', Dates: '#fb923c', Database: '#14b8a6', AI: '#c084fc',
  HTTP: '#fb923c', Music: '#06b6d4', Runtime: '#94a3b8', Testing: '#64748b',
};

const exec = (id, label = '') => ({ id, label, type: 'exec', kind: 'exec' });
const pin = (id, label, type = 'any', extra = {}) => ({ id, label, type, kind: 'data', ...extra });
const f = (key, label, type = 'text', extra = {}) => ({ key, label, type, ...extra });
const hidden = (key, value) => ({ key, label: key, type: 'text', hidden: true, default: value });
const checkbox = (key, label, def = false) => f(key, label, 'checkbox', { default: def });
const select = (key, label, options, def) => f(key, label, 'select', { options, default: def ?? options[0] });

function data(type, title, category, operation, outputs, fields = [], options = {}) {
  return {
    type, title, category, operation,
    color: COLORS[category] || '#64748b',
    icon: options.icon || title.slice(0, 2).toUpperCase(),
    description: options.description || `${title} — ${operation.replace(/\./g, ' ')} node.`,
    special: options.special || 'data',
    inputs: options.inputs || [],
    outputs: outputs || [pin('value', 'Value', 'any')],
    fields,
    width: options.width || 224,
    aliases: options.aliases || [],
    keywords: options.keywords || [],
    permissions: options.permissions || [],
    intents: options.intents || [],
    examples: options.examples || [],
    errors: options.errors || [],
    hidden: options.hidden === true,
  };
}

function action(type, title, category, operation, inputs, fields = [], options = {}) {
  return {
    type, title, category, operation,
    color: COLORS[category] || '#64748b',
    icon: options.icon || title.slice(0, 2).toUpperCase(),
    description: options.description || `${title} — ${operation.replace(/\./g, ' ')} action.`,
    special: options.special || null,
    inputs: [exec('exec'), ...(inputs || [])],
    outputs: [exec('next'), ...(options.outputs || [])],
    fields,
    width: options.width || 230,
    aliases: options.aliases || [],
    keywords: options.keywords || [],
    permissions: options.permissions || [],
    intents: options.intents || [],
    examples: options.examples || [],
    errors: options.errors || [],
    hidden: options.hidden === true,
  };
}

function entry(type, title, category, outputs, description, options = {}) {
  return {
    type, title, category, operation: 'entry',
    color: COLORS[category] || '#64748b',
    icon: options.icon || 'EV',
    description,
    special: 'entry',
    inputs: [],
    outputs: [exec('next'), ...outputs],
    fields: options.fields || [],
    width: options.width || 240,
    aliases: options.aliases || [],
    keywords: options.keywords || [],
    permissions: [],
    intents: options.intents || [],
    examples: options.examples || [],
    errors: options.errors || [],
  };
}

const botPropFields = [
  select('property', 'Property', ['id', 'username', 'avatar', 'avatarURL', 'user', 'uptime', 'latency', 'guildCount', 'channelCount', 'applicationId', 'applicationName', 'readyAt', 'tag'], 'id'),
];

const ENTRY_EVENT_DOCS = {
  'event-command': { aliases: ['slash command received', 'interaction', 'chat input'], intents: ['Guilds'] },
  'event-prefix': { aliases: ['prefix command received', 'message command'], intents: ['MessageContent'] },
  'event-button': { aliases: ['button click', 'button interaction'], intents: ['Guilds'] },
  'event-select': { aliases: ['select menu', 'dropdown interaction'], intents: ['Guilds'] },
  'event-modal': { aliases: ['modal submit', 'form submit'], intents: ['Guilds'] },
  'event-role-update': { aliases: ['role changed', 'role update'], intents: ['Guilds'] },
  'event-channel-update': { aliases: ['channel changed', 'channel update'], intents: ['Guilds'] },
  'event-guild-remove': { aliases: ['bot left server', 'guild removed'], intents: ['Guilds'] },
  'event-scheduled': { aliases: ['scheduled event', 'guild event'], intents: ['GuildScheduledEvents'] },
};

export const FLOW_CORE_NODES = [
  /* ------------------------------------------------------------------- bot */
  data('bot-info', 'Bot Info', 'Bot', 'bot.info', [
    pin('id', 'Bot id', 'string'), pin('username', 'Bot username', 'string'), pin('avatar', 'Avatar URL', 'string'),
    pin('user', 'Bot user', 'User'), pin('uptime', 'Uptime (ms)', 'number'), pin('latency', 'Latency (ms)', 'number'),
    pin('guildCount', 'Guild count', 'number'), pin('applicationId', 'Application id', 'string'),
  ], [], {
    description: 'Reads identity, uptime, latency and guild counts from the logged-in client.',
    aliases: ['get bot id', 'client id', 'bot user', 'bot avatar', 'bot latency', 'bot uptime', 'guild count', 'application id'],
    examples: ['Show uptime and latency in a /status command.'],
    errors: ['Returns empty values when the client has not logged in yet.'],
  }),
  data('bot-property', 'Get Bot Property', 'Bot', 'bot.property', [pin('value', 'Value', 'any')], botPropFields, {
    description: 'Reads one client property. Use Bot Info for several at once.',
    aliases: ['bot id', 'client id', 'get bot user', 'bot username', 'bot avatar', 'application id'],
  }),
  data('bot-fetch-user', 'Fetch User by Id', 'Bot', 'discord.fetchUser', [pin('user', 'User', 'User')], [
    f('id', 'User id', 'text'), f('fallback', 'Fallback user (JSON)', 'json'),
  ], {
    inputs: [pin('userId', 'User id', 'string')],
    aliases: ['fetch user', 'get user', 'lookup user'],
    errors: ['Unknown user ids throw; add a fallback if the user may not exist.'],
  }),
  data('bot-fetch-guild', 'Fetch Guild by Id', 'Bot', 'discord.fetchGuild', [pin('guild', 'Guild', 'Guild')], [
    f('id', 'Guild id', 'text'),
  ], {
    inputs: [pin('guildId', 'Guild id', 'string')],
    aliases: ['fetch guild', 'get server', 'lookup guild'],
  }),
  data('bot-fetch-channel', 'Fetch Channel by Id', 'Bot', 'discord.fetchChannel', [pin('channel', 'Channel', 'Channel')], [
    f('id', 'Channel id', 'text'),
  ], {
    inputs: [pin('channelId', 'Channel id', 'string')],
    aliases: ['fetch channel', 'get channel', 'lookup channel'],
  }),
  data('bot-fetch-member', 'Fetch Member by Id', 'Bot', 'discord.fetchMember', [pin('member', 'Member', 'GuildMember')], [
    f('id', 'User id', 'text'),
  ], {
    inputs: [pin('guild', 'Guild', 'Guild'), pin('userId', 'User id', 'string')],
    aliases: ['fetch member', 'get member', 'lookup member'],
  }),
  data('bot-permissions', 'Bot Permissions in Channel', 'Bot', 'discord.botPermissions', [
    pin('allowed', 'Allowed', 'boolean'), pin('missing', 'Missing', 'array'),
  ], [
    f('permissions', 'Permissions (comma separated)', 'text', { default: 'ViewChannel,SendMessages', help: 'PermissionFlagsBits names.' }),
  ], {
    inputs: [pin('channel', 'Channel', 'Channel')],
    aliases: ['check bot permissions', 'can send', 'bot can'],
  }),

  /* ---------------------------------------------------------------- events */
  entry('event-command', 'Slash Command Received', 'Events', [
    pin('interaction', 'Interaction', 'Interaction'), pin('user', 'User', 'User'), pin('member', 'Member', 'GuildMember'),
    pin('guild', 'Guild', 'Guild'), pin('channel', 'Channel', 'Channel'), pin('commandName', 'Command name', 'string'),
    pin('options', 'Options', 'json'),
  ], 'Runs when a slash command is used. Command scripts use Command Entry instead.', ENTRY_EVENT_DOCS['event-command']),
  entry('event-prefix', 'Prefix Command Received', 'Events', [
    pin('message', 'Message', 'Message'), pin('author', 'Author', 'User'), pin('channel', 'Channel', 'Channel'),
    pin('guild', 'Guild', 'Guild'), pin('commandName', 'Command name', 'string'), pin('args', 'Arguments', 'array'),
  ], 'Runs when a message starts with the configured prefix. Requires Message Content intent.', ENTRY_EVENT_DOCS['event-prefix']),
  entry('event-button', 'Button Clicked', 'Events', [
    pin('interaction', 'Interaction', 'Interaction'), pin('customId', 'Custom id', 'string'), pin('user', 'User', 'User'),
    pin('member', 'Member', 'GuildMember'), pin('guild', 'Guild', 'Guild'), pin('channel', 'Channel', 'Channel'),
    pin('message', 'Message', 'Message'),
  ], 'Runs when a button component is clicked.', ENTRY_EVENT_DOCS['event-button']),
  entry('event-select', 'Select Menu Used', 'Events', [
    pin('interaction', 'Interaction', 'Interaction'), pin('customId', 'Custom id', 'string'), pin('values', 'Selected values', 'array'),
    pin('user', 'User', 'User'), pin('guild', 'Guild', 'Guild'), pin('channel', 'Channel', 'Channel'),
  ], 'Runs when a string/user/role/channel select menu is used.', ENTRY_EVENT_DOCS['event-select']),
  entry('event-modal', 'Modal Submitted', 'Events', [
    pin('interaction', 'Interaction', 'Interaction'), pin('customId', 'Custom id', 'string'), pin('fields', 'Field values', 'object'),
    pin('user', 'User', 'User'), pin('guild', 'Guild', 'Guild'), pin('channel', 'Channel', 'Channel'),
  ], 'Runs when a modal is submitted. `fields` maps TextInput custom ids to values.', ENTRY_EVENT_DOCS['event-modal']),
  entry('event-role-update', 'Role Updated', 'Events', [
    pin('oldRole', 'Old role', 'Role'), pin('role', 'Role', 'Role'), pin('guild', 'Guild', 'Guild'),
  ], 'Runs when a role is renamed, recoloured or its permissions change.', ENTRY_EVENT_DOCS['event-role-update']),
  entry('event-channel-update', 'Channel Updated', 'Events', [
    pin('oldChannel', 'Old channel', 'Channel'), pin('channel', 'Channel', 'Channel'), pin('guild', 'Guild', 'Guild'),
  ], 'Runs when a channel is edited.', ENTRY_EVENT_DOCS['event-channel-update']),
  entry('event-guild-remove', 'Bot Removed from Guild', 'Events', [
    pin('guild', 'Guild', 'Guild'),
  ], 'Runs when the bot is removed from a guild (or the guild is deleted).', ENTRY_EVENT_DOCS['event-guild-remove']),
  entry('event-scheduled', 'Scheduled Event Update', 'Events', [
    pin('event', 'Scheduled event', 'any'), pin('guild', 'Guild', 'Guild'), pin('action', 'Action', 'string'),
  ], 'Runs when a guild scheduled event is created, updated or deleted.', ENTRY_EVENT_DOCS['event-scheduled']),
  entry('event-track-start', 'Music Track Started', 'Music', [
    pin('player', 'Player', 'any'), pin('track', 'Track', 'object'), pin('title', 'Title', 'string'),
    pin('author', 'Author', 'string'), pin('guildId', 'Guild id', 'string'),
  ], 'Runs when Lavalink starts a track. Requires a connected Lavalink node.', { aliases: ['track start', 'now playing', 'song started'] }),
  entry('event-track-end', 'Music Track Ended', 'Music', [
    pin('player', 'Player', 'any'), pin('track', 'Track', 'object'), pin('reason', 'Reason', 'string'),
    pin('guildId', 'Guild id', 'string'),
  ], 'Runs when a Lavalink track ends, is skipped or fails.', { aliases: ['track end', 'song ended', 'queue next'] }),
  entry('event-player-error', 'Music Player Error', 'Music', [
    pin('node', 'Lavalink node', 'any'), pin('error', 'Error', 'Error'), pin('player', 'Player', 'any'),
  ], 'Runs when the Lavalink manager reports an error.', { aliases: ['lavalink error', 'music error'] }),

  /* -------------------------------------------------------------- messages */
  action('message-attachment', 'Send Attachment', 'Messages', 'discord.message.attachment', [
    pin('channel', 'Channel', 'Channel'), pin('content', 'Message', 'string'), pin('path', 'File path or URL', 'string'),
    pin('name', 'File name', 'string'),
  ], [], {
    aliases: ['send file', 'attach file', 'upload image', 'send attachment'],
    errors: ['Local paths must be readable by the bot process.', 'Discord limits uploads to 8/25 MB depending on the guild tier.'],
  }),
  action('message-unpin', 'Unpin Message', 'Messages', 'discord.message.unpin', [pin('message', 'Message', 'Message')], [], {
    aliases: ['unpin'],
  }),
  action('message-unreact', 'Remove Reaction', 'Messages', 'discord.message.unreact', [
    pin('message', 'Message', 'Message'), pin('emoji', 'Emoji', 'string'), pin('user', 'User', 'User'),
  ], [checkbox('all', 'Remove all of this emoji', false)], {
    aliases: ['remove reaction', 'unreact'],
  }),
  action('message-dm', 'Send Direct Message', 'Messages', 'discord.message.dm', [
    pin('user', 'User', 'User'), pin('content', 'Content', 'string'), pin('embeds', 'Embeds', 'json'),
    pin('components', 'Components', 'json'),
  ], [], {
    aliases: ['send dm', 'direct message', 'private message'],
    errors: ['Users with DMs disabled or no shared guild cannot be messaged.'],
  }),
  action('message-typing', 'Send Typing Indicator', 'Messages', 'discord.message.typing', [
    pin('channel', 'Channel', 'Channel'),
  ], [], { aliases: ['typing', 'start typing'] }),
  action('message-collect-messages', 'Collect Messages', 'Messages', 'discord.message.collectMany', [
    pin('channel', 'Channel', 'Channel'),
  ], [
    f('count', 'How many', 'number', { default: 1, min: 1 }),
    f('timeSeconds', 'Timeout (seconds)', 'number', { default: 30, min: 1 }),
    select('filter', 'Filter', ['any', 'same-author', 'not-bot'], 'same-author'),
  ], {
    outputs: [pin('messages', 'Messages', 'array'), pin('message', 'First message', 'Message')],
    aliases: ['await messages', 'message collector', 'collect messages'],
  }),
  action('message-collect-reactions', 'Collect Reactions', 'Messages', 'discord.message.collectReactions', [
    pin('message', 'Message', 'Message'),
  ], [
    f('emoji', 'Emoji (blank = any)', 'text'), f('count', 'How many', 'number', { default: 1, min: 1 }),
    f('timeSeconds', 'Timeout (seconds)', 'number', { default: 60, min: 1 }),
  ], {
    outputs: [pin('users', 'Users', 'array'), pin('reaction', 'Reaction', 'any')],
    aliases: ['reaction collector', 'await reaction'],
  }),

  /* --------------------------------------------------------- users/members */
  data('user-get', 'Get User Property', 'Guild', 'discord.user.get', [
    pin('value', 'Value', 'any'), pin('id', 'Id', 'string'), pin('username', 'Username', 'string'),
    pin('displayName', 'Display name', 'string'), pin('avatarURL', 'Avatar URL', 'string'), pin('isBot', 'Is bot', 'boolean'),
    pin('createdAt', 'Created at', 'string'),
  ], [
    select('property', 'Property', ['id', 'username', 'displayName', 'avatarURL', 'isBot', 'createdAt', 'createdTimestamp', 'discriminator', 'bannerURL'], 'id'),
  ], {
    inputs: [pin('user', 'User', 'User')],
    aliases: ['get user id', 'get username', 'display name', 'avatar url', 'check bot', 'account creation date'],
  }),
  data('member-get', 'Get Member Property', 'Guild', 'discord.member.get', [
    pin('value', 'Value', 'any'), pin('displayName', 'Display name', 'string'), pin('roles', 'Roles', 'array'),
    pin('joinedAt', 'Joined at', 'string'), pin('nickname', 'Nickname', 'string'),
  ], [
    select('property', 'Property', ['displayName', 'nickname', 'joinedAt', 'joinedTimestamp', 'roles', 'id', 'permissions', 'isOwner'], 'displayName'),
  ], {
    inputs: [pin('member', 'Member', 'GuildMember')],
    aliases: ['get member', 'join date', 'member roles', 'display name', 'member nickname'],
  }),
  data('member-has-role', 'Member Has Role', 'Guild', 'discord.member.hasRole', [pin('value', 'Has role', 'boolean')], [
    f('roleId', 'Role id or name', 'text'),
  ], {
    inputs: [pin('member', 'Member', 'GuildMember'), pin('role', 'Role', 'Role')],
    aliases: ['check role', 'has role'],
  }),
  action('member-nickname', 'Set Nickname', 'Guild', 'discord.member.nickname', [pin('member', 'Member', 'GuildMember')], [
    f('nickname', 'Nickname', 'text'), f('reason', 'Reason', 'text'),
  ], { aliases: ['change nickname', 'set nickname'] }),
  action('member-timeout-remove', 'Remove Timeout', 'Guild', 'discord.member.timeoutRemove', [pin('member', 'Member', 'GuildMember')], [
    f('reason', 'Reason', 'text'),
  ], { aliases: ['untimeout', 'remove timeout'] }),
  action('member-unban', 'Unban Member', 'Guild', 'discord.member.unban', [pin('guild', 'Guild', 'Guild'), pin('userId', 'User id', 'string')], [
    f('reason', 'Reason', 'text'),
  ], { aliases: ['unban'] }),
  action('member-kick', 'Kick Member', 'Guild', 'discord.member.kick', [pin('member', 'Member', 'GuildMember')], [
    f('reason', 'Reason', 'text'),
  ], { aliases: ['kick'], permissions: ['KickMembers'], errors: ['The bot role must be above the target member.'] }),
  action('member-ban', 'Ban Member', 'Guild', 'discord.member.ban', [pin('member', 'Member', 'GuildMember')], [
    f('reason', 'Reason', 'text'), f('deleteDays', 'Delete messages (days)', 'number', { default: 0, min: 0, max: 7 }),
  ], { aliases: ['ban'], permissions: ['BanMembers'] }),
  action('member-timeout', 'Timeout Member', 'Guild', 'discord.member.timeout', [pin('member', 'Member', 'GuildMember')], [
    f('minutes', 'Minutes', 'number', { default: 10, min: 1 }), f('reason', 'Reason', 'text'),
  ], { aliases: ['mute member', 'timeout'], permissions: ['ModerateMembers'] }),
  action('role-add', 'Add Role', 'Guild', 'discord.role.add', [pin('member', 'Member', 'GuildMember'), pin('role', 'Role', 'Role')], [], {
    aliases: ['give role', 'add role'], permissions: ['ManageRoles'],
  }),
  action('role-remove', 'Remove Role', 'Guild', 'discord.role.remove', [pin('member', 'Member', 'GuildMember'), pin('role', 'Role', 'Role')], [], {
    aliases: ['take role', 'remove role'], permissions: ['ManageRoles'],
  }),

  /* ------------------------------------------------------- guilds/channels */
  data('guild-get', 'Get Guild Property', 'Guild', 'discord.guild.get', [
    pin('value', 'Value', 'any'), pin('id', 'Id', 'string'), pin('name', 'Name', 'string'), pin('icon', 'Icon URL', 'string'),
    pin('ownerId', 'Owner id', 'string'), pin('memberCount', 'Member count', 'number'), pin('createdAt', 'Created', 'string'),
  ], [
    select('property', 'Property', ['id', 'name', 'icon', 'ownerId', 'memberCount', 'createdAt', 'description', 'preferredLocale', 'premiumTier'], 'name'),
  ], {
    inputs: [pin('guild', 'Guild', 'Guild')],
    aliases: ['guild id', 'guild name', 'server icon', 'server owner', 'member count'],
  }),
  data('channel-get', 'Get Channel Property', 'Guild', 'discord.channel.get', [
    pin('value', 'Value', 'any'), pin('id', 'Id', 'string'), pin('name', 'Name', 'string'), pin('type', 'Type', 'any'), pin('parentId', 'Parent id', 'string'),
  ], [
    select('property', 'Property', ['id', 'name', 'type', 'parentId', 'topic', 'nsfw', 'rateLimitPerUser', 'position', 'guildId', 'createdAt', 'isThread', 'isVoice', 'isText'], 'name'),
  ], {
    inputs: [pin('channel', 'Channel', 'Channel')],
    aliases: ['channel id', 'channel name', 'channel type', 'get channel'],
  }),
  data('role-get', 'Get Role Property', 'Guild', 'discord.role.get', [
    pin('value', 'Value', 'any'), pin('id', 'Id', 'string'), pin('name', 'Name', 'string'), pin('color', 'Colour', 'string'), pin('position', 'Position', 'number'),
  ], [
    select('property', 'Property', ['id', 'name', 'color', 'hexColor', 'position', 'permissions', 'mentionable', 'hoist', 'managed', 'createdAt'], 'name'),
  ], {
    inputs: [pin('role', 'Role', 'Role')],
    aliases: ['role id', 'role name', 'role colour'],
  }),
  data('guild-channels-list', 'Get All Channels', 'Guild', 'discord.guild.channels', [pin('channels', 'Channels', 'array'), pin('count', 'Count', 'number')], [], {
    inputs: [pin('guild', 'Guild', 'Guild')], aliases: ['list channels', 'all channels'],
  }),
  data('guild-roles-list', 'Get All Roles', 'Guild', 'discord.guild.roles', [pin('roles', 'Roles', 'array'), pin('count', 'Count', 'number')], [], {
    inputs: [pin('guild', 'Guild', 'Guild')], aliases: ['list roles', 'all roles'],
  }),
  data('guild-members-list', 'Get All Members', 'Guild', 'discord.guild.members', [pin('members', 'Members', 'array'), pin('count', 'Count', 'number')], [
    f('limit', 'Limit', 'number', { default: 100, min: 1, max: 1000 }),
  ], {
    inputs: [pin('guild', 'Guild', 'Guild')], aliases: ['list members', 'all members'], intents: ['GuildMembers'],
  }),
  action('channel-edit', 'Edit Channel', 'Guild', 'discord.channel.edit', [pin('channel', 'Channel', 'Channel')], [
    f('name', 'Name', 'text'), f('topic', 'Topic', 'text'), checkbox('nsfw', 'NSFW', false),
    f('slowmode', 'Slowmode (seconds)', 'number', { default: 0, min: 0 }), f('parentId', 'Category id', 'text'),
  ], { aliases: ['rename channel', 'set channel topic'], permissions: ['ManageChannels'] }),
  action('channel-category-create', 'Create Category', 'Guild', 'discord.channel.categoryCreate', [pin('guild', 'Guild', 'Guild')], [
    f('name', 'Name', 'text', { default: 'New category' }), f('position', 'Position', 'number', { default: 0 }),
  ], { outputs: [pin('channel', 'Category', 'Channel')], aliases: ['new category'], permissions: ['ManageChannels'] }),
  action('channel-overwrite', 'Set Channel Permissions', 'Guild', 'discord.channel.overwrite', [pin('channel', 'Channel', 'Channel'), pin('targetId', 'Role or user id', 'string')], [
    select('type', 'Target type', ['role', 'member'], 'role'),
    f('allow', 'Allow (comma separated)', 'text'), f('deny', 'Deny (comma separated)', 'text'),
  ], { aliases: ['permission overwrite', 'channel permissions'], permissions: ['ManageRoles'] }),
  data('invite-list', 'Fetch Invites', 'Guild', 'discord.guild.invites', [pin('invites', 'Invites', 'array'), pin('count', 'Count', 'number')], [], {
    inputs: [pin('guild', 'Guild', 'Guild')], aliases: ['list invites', 'fetch invites'],
  }),
  action('channel-archive-thread', 'Archive Thread', 'Guild', 'discord.thread.archive', [pin('thread', 'Thread', 'Thread')], [
    checkbox('archived', 'Archived', true), checkbox('locked', 'Locked', false),
  ], { aliases: ['close thread', 'archive thread'] }),

  /* ----------------------------------------------------------- interactions */
  data('interaction-get', 'Get Interaction Property', 'Commands', 'discord.interaction.get', [
    pin('value', 'Value', 'any'), pin('commandName', 'Command name', 'string'), pin('customId', 'Custom id', 'string'),
    pin('user', 'User', 'User'), pin('member', 'Member', 'GuildMember'), pin('guild', 'Guild', 'Guild'),
    pin('channel', 'Channel', 'Channel'),
  ], [
    select('property', 'Property', ['commandName', 'customId', 'user', 'member', 'guild', 'channel', 'id', 'type', 'locale', 'replied', 'deferred'], 'commandName'),
  ], {
    inputs: [pin('interaction', 'Interaction', 'Interaction')],
    aliases: ['get command name', 'interaction user', 'interaction member', 'interaction guild', 'interaction channel', 'custom id'],
  }),
  data('interaction-option-typed', 'Get Typed Command Option', 'Commands', 'discord.interaction.optionTyped', [
    pin('value', 'Value', 'any'), pin('focused', 'Is focused', 'boolean'),
  ], [
    f('name', 'Option name', 'text', { default: 'query', required: true }),
    select('type', 'Value type', ['string', 'integer', 'number', 'boolean', 'user', 'member', 'channel', 'role', 'mentionable', 'attachment'], 'string'),
    f('fallback', 'Fallback (JSON)', 'json', { default: null }),
  ], {
    inputs: [pin('interaction', 'Interaction', 'Interaction')],
    aliases: ['command argument', 'slash option', 'get option'],
  }),
  data('command-args', 'Get Command Arguments', 'Commands', 'discord.command.args', [
    pin('args', 'Arguments', 'array'), pin('text', 'Raw text', 'string'), pin('count', 'Count', 'number'),
  ], [], {
    inputs: [pin('message', 'Message', 'Message')],
    aliases: ['prefix args', 'arguments'],
  }),

  /* ------------------------------------------------------------ flow control */
  {
    type: 'sequence', title: 'Sequence', category: 'Logic', operation: 'logic.sequence',
    color: COLORS.Logic, icon: '1>', special: 'sequence',
    description: 'Runs up to three connected branches in order, then continues.',
    inputs: [exec('exec')],
    outputs: [exec('one', 'First'), exec('two', 'Second'), exec('three', 'Third'), exec('next', 'After all')],
    fields: [], width: 200, aliases: ['ordered steps'], keywords: ['order', 'steps'],
  },
  {
    type: 'parallel', title: 'Parallel', category: 'Logic', operation: 'logic.parallel',
    color: COLORS.Logic, icon: '||', special: 'parallel',
    description: 'Runs every branch connected to “Branches” at the same time, then continues.',
    inputs: [exec('exec')],
    outputs: [exec('branch', 'Branches'), exec('next', 'After all')],
    fields: [], width: 210, aliases: ['at the same time', 'concurrent'], keywords: ['async', 'concurrent'],
    errors: ['Branches share the event context but not local variables.'],
  },
  {
    type: 'for-loop', title: 'For Loop', category: 'Logic', operation: 'logic.for',
    color: COLORS.Logic, icon: 'FOR', special: 'loop',
    description: 'Counts from Start to End (exclusive) by Step, running the body each time.',
    inputs: [exec('exec')],
    outputs: [exec('body', 'For each'), exec('done', 'Done'), pin('index', 'Index', 'number'), pin('value', 'Value', 'number')],
    fields: [
      f('start', 'Start', 'number', { default: 0 }), f('end', 'End (exclusive)', 'number', { default: 10 }),
      f('step', 'Step', 'number', { default: 1 }), f('maxIterations', 'Max iterations', 'number', { default: 10000, min: 1 }),
    ],
    width: 220, aliases: ['counted loop', 'repeat n times'],
  },
  {
    type: 'break', title: 'Break Loop', category: 'Logic', operation: 'logic.break',
    color: COLORS.Logic, icon: 'BR', special: 'break', description: 'Exits the nearest enclosing loop immediately.',
    inputs: [exec('exec')], outputs: [], fields: [], width: 160, aliases: ['stop loop', 'exit loop'],
  },
  {
    type: 'continue', title: 'Continue Loop', category: 'Logic', operation: 'logic.continue',
    color: COLORS.Logic, icon: 'CN', special: 'continue', description: 'Skips to the next iteration of the nearest loop.',
    inputs: [exec('exec')], outputs: [], fields: [], width: 170, aliases: ['next iteration', 'skip iteration'],
  },
  {
    type: 'stop', title: 'Stop Flow', category: 'Logic', operation: 'logic.stop',
    color: COLORS.Logic, icon: 'ST', special: 'stop', description: 'Ends this flow immediately without an error.',
    inputs: [exec('exec')], outputs: [], fields: [], width: 160, aliases: ['stop execution', 'end flow', 'halt'],
  },
  action('throw', 'Throw Error', 'Logic', 'logic.throw', [pin('message', 'Message', 'string')], [
    f('message', 'Message', 'text', { default: 'Flow error' }),
  ], { aliases: ['raise error', 'fail'], outputs: [], icon: '!' }),
  {
    type: 'retry', title: 'Retry', category: 'Logic', operation: 'logic.retry',
    color: COLORS.Logic, icon: 'RT', special: 'retry',
    description: 'Runs the connected body until it succeeds or the attempt limit is reached.',
    inputs: [exec('exec'), pin('attempts', 'Attempts', 'number'), pin('delayMs', 'Delay between (ms)', 'number')],
    outputs: [exec('body', 'Try'), exec('done', 'Success'), exec('failed', 'Failed'), pin('error', 'Last error', 'Error'), pin('tries', 'Tries', 'number')],
    fields: [f('attempts', 'Attempts', 'number', { default: 3, min: 1 }), f('delayMs', 'Delay (ms)', 'number', { default: 500, min: 0 })],
    width: 220, aliases: ['try again', 'backoff'], keywords: ['error', 'attempts'],
  },
  {
    type: 'logic-op', title: 'Logic / Comparison', category: 'Data', operation: 'logic.op',
    color: COLORS.Data, icon: 'LG', special: 'data',
    description: 'Boolean logic and comparisons on two values, including null/empty checks and type tests.',
    inputs: [pin('a', 'A', 'any'), pin('b', 'B', 'any')],
    outputs: [pin('value', 'Result', 'boolean'), pin('type', 'A type', 'string')],
    fields: [
      select('operator', 'Operator', ['==', '!=', '===', '!==', '>', '>=', '<', '<=', 'contains', 'notContains', 'startsWith', 'endsWith', 'and', 'or', 'not', 'xor', 'isNull', 'isUndefined', 'isEmpty', 'exists', 'typeEquals'], '=='),
      f('a', 'A', 'json'), f('b', 'B', 'json'), f('compareType', 'Expected type (for typeEquals)', 'text', { default: 'string' }),
    ],
    width: 230, aliases: ['equals', 'not equals', 'greater than', 'less than', 'and', 'or', 'not', 'xor', 'is null', 'is empty', 'exists'],
  },

  /* --------------------------------------------------------------- variables */
  {
    type: 'variable-get', title: 'Get Variable', category: 'Variables', operation: 'data.varGet',
    color: COLORS.Variables, icon: 'V?', special: 'data',
    description: 'Reads a variable from the selected scope.',
    inputs: [], outputs: [pin('value', 'Value', 'any'), pin('found', 'Found', 'boolean')],
    fields: [
      f('name', 'Name', 'text', { default: 'myVariable', required: true }),
      select('scope', 'Scope', ['flow', 'event', 'global', 'persistent', 'user', 'guild'], 'flow'),
      f('fallback', 'Fallback (JSON)', 'json'),
    ],
    width: 220, aliases: ['variable', 'read variable'], keywords: ['state', 'scope'],
  },
  {
    type: 'variable-set', title: 'Set Variable', category: 'Variables', operation: 'data.varSet',
    color: COLORS.Variables, icon: 'V=', special: null,
    description: 'Writes a variable in the selected scope and passes the value on.',
    inputs: [exec('exec'), pin('value', 'Value', 'any')], outputs: [exec('next'), pin('value', 'Value', 'any'), pin('oldValue', 'Previous value', 'any')],
    fields: [
      f('name', 'Name', 'text', { default: 'myVariable', required: true }),
      select('scope', 'Scope', ['flow', 'event', 'global', 'persistent', 'user', 'guild'], 'flow'),
      f('value', 'Inline value (JSON)', 'json'),
    ],
    width: 230, aliases: ['write variable', 'declare variable', 'assign'],
  },
  action('variable-declare', 'Declare Variable', 'Variables', 'data.varSet', [pin('value', 'Value', 'any')], [
    f('name', 'Name', 'text', { default: 'myVariable', required: true }),
    select('scope', 'Scope', ['flow', 'event', 'global', 'persistent', 'user', 'guild'], 'flow'),
  ], { aliases: ['declare', 'local variable'], outputs: [pin('value', 'Value', 'any')] }),
  action('variable-delete', 'Delete Variable', 'Variables', 'data.varDelete', [], [
    f('name', 'Name', 'text', { default: 'myVariable', required: true }),
    select('scope', 'Scope', ['flow', 'event', 'global', 'persistent', 'user', 'guild'], 'flow'),
  ], { aliases: ['remove variable', 'unset'], outputs: [pin('deleted', 'Deleted', 'boolean')] }),
  action('variable-increment', 'Increment Variable', 'Variables', 'data.varInc', [], [
    f('name', 'Name', 'text', { default: 'counter', required: true }),
    f('amount', 'Amount', 'number', { default: 1 }),
    select('scope', 'Scope', ['flow', 'event', 'global', 'persistent', 'user', 'guild'], 'persistent'),
  ], { aliases: ['add to variable', 'count up'], outputs: [pin('value', 'New value', 'number')] }),
  action('variable-decrement', 'Decrement Variable', 'Variables', 'data.varInc', [], [
    f('name', 'Name', 'text', { default: 'counter', required: true }),
    f('amount', 'Amount', 'number', { default: -1 }),
    select('scope', 'Scope', ['flow', 'event', 'global', 'persistent', 'user', 'guild'], 'persistent'),
  ], { aliases: ['subtract from variable', 'count down'], outputs: [pin('value', 'New value', 'number')] }),

  /* ----------------------------------------------------------------- strings */
  data('string-op', 'String Operation', 'Strings', 'data.stringOp', [pin('value', 'Result', 'any'), pin('length', 'Length', 'number')], [
    select('operation', 'Operation', [
      'concat', 'template', 'split', 'join', 'replace', 'replaceAll', 'contains', 'startsWith', 'endsWith',
      'trim', 'uppercase', 'lowercase', 'substring', 'length', 'regexMatch', 'regexReplace', 'toString',
      'padStart', 'padEnd', 'repeat', 'charAt', 'urlEncode', 'urlDecode',
    ], 'uppercase'),
    f('input', 'Input', 'textarea', { rows: 2 }), f('a', 'Find / separator', 'text'), f('b', 'Replace / join with', 'text'),
    f('flags', 'Regex flags', 'text', { default: 'g' }), f('amount', 'Number (pad/repeat/charAt)', 'number', { default: 0 }),
  ], {
    inputs: [pin('input', 'Input', 'string'), pin('a', 'A', 'string'), pin('b', 'B', 'string')],
    aliases: ['concatenate', 'join text', 'split text', 'replace text', 'uppercase', 'lowercase', 'trim', 'substring', 'length', 'regex'],
  }),
  data('string-builder', 'Template String', 'Strings', 'data.template', [pin('value', 'Text', 'string')], [
    f('template', 'Template', 'textarea', { rows: 3, default: 'Hello {name}!' }),
    f('vars', 'Named values (JSON object)', 'json', { rows: 3, default: {} }),
  ], {
    inputs: [pin('name', 'name', 'any'), pin('vars', 'Values', 'object')],
    aliases: ['interpolate', 'format text', 'template'],
  }),

  /* -------------------------------------------------------------------- math */
  data('math-op', 'Math Operation', 'Math', 'data.math', [pin('value', 'Result', 'number')], [
    select('operation', 'Operation', [
      'add', 'subtract', 'multiply', 'divide', 'modulo', 'power', 'sqrt', 'round', 'floor', 'ceil',
      'abs', 'min', 'max', 'clamp', 'random', 'randomInt', 'percentage',
    ], 'add'),
    f('a', 'A', 'number', { default: 0 }), f('b', 'B', 'number', { default: 0 }), f('c', 'C / max / precision', 'number', { default: 0 }),
  ], {
    inputs: [pin('a', 'A', 'number'), pin('b', 'B', 'number')],
    aliases: ['add', 'subtract', 'multiply', 'divide', 'modulo', 'power', 'square root', 'round', 'floor', 'ceiling', 'absolute', 'minimum', 'maximum', 'clamp', 'percentage'],
  }),

  /* ------------------------------------------------------------------ arrays */
  data('array-op', 'Array Operation', 'Arrays', 'data.arrayOp', [pin('value', 'Result', 'any'), pin('length', 'Length', 'number')], [
    select('operation', 'Operation', [
      'create', 'get', 'set', 'append', 'remove', 'insert', 'find', 'findIndex', 'filter', 'map', 'reduce',
      'sort', 'reverse', 'shuffle', 'random', 'contains', 'length', 'slice', 'merge', 'unique',
    ], 'append'),
    f('input', 'Array (JSON)', 'json', { rows: 2, default: [] }),
    f('argument', 'Argument / path / value', 'json'),
    f('path', 'Map/filter path (e.g. user.name)', 'text'),
    f('value', 'Value (for equals)', 'json'),
    f('start', 'Start index', 'number', { default: 0 }),
    f('end', 'End index', 'number', { default: 0 }),
  ], {
    inputs: [pin('input', 'Array', 'array'), pin('argument', 'Argument', 'any')],
    aliases: ['create array', 'get item', 'set item', 'append', 'remove', 'insert', 'find', 'filter', 'map', 'reduce', 'sort', 'reverse', 'shuffle', 'random item', 'contains', 'length', 'slice', 'merge', 'remove duplicates'],
  }),

  /* ----------------------------------------------------------------- objects */
  data('object-op', 'Object / JSON Operation', 'Objects', 'data.objectOp', [pin('value', 'Result', 'any'), pin('found', 'Found', 'boolean')], [
    select('operation', 'Operation', ['create', 'get', 'set', 'delete', 'keys', 'values', 'entries', 'merge', 'clone', 'parse', 'stringify', 'validate', 'has'], 'get'),
    f('input', 'Object / JSON', 'json', { rows: 3, default: {} }),
    f('path', 'Path (a.b[0].c)', 'text'), f('value', 'Value', 'json'), f('merge', 'Second object', 'json', { rows: 2, default: {} }),
  ], {
    inputs: [pin('input', 'Object', 'any'), pin('path', 'Path', 'string'), pin('value', 'Value', 'any')],
    aliases: ['create object', 'get property', 'set property', 'delete property', 'nested property', 'keys', 'values', 'entries', 'merge objects', 'clone object', 'parse json', 'stringify json', 'validate json'],
  }),
  data('property-get', 'Get Property (Universal)', 'Objects', 'data.getProperty', [
    pin('value', 'Value', 'any'), pin('found', 'Found', 'boolean'), pin('isNull', 'Is null', 'boolean'),
    pin('isUndefined', 'Is undefined', 'boolean'), pin('type', 'Type', 'string'), pin('destructured', 'Destructured', 'object'),
  ], [
    f('path', 'Property path', 'text', { default: 'user.id', placeholder: 'user.id or user?.id or items[0].name' }),
    f('fallback', 'Fallback value (JSON)', 'json'),
    f('destructure', 'Also extract (JSON array of paths)', 'json', { rows: 3, default: [] }),
    checkbox('optional', 'Optional chaining (never throw on missing)', true),
  ], {
    inputs: [pin('object', 'Object', 'any'), pin('path', 'Path', 'string')],
    description: 'Reads nested properties from any object with optional chaining, dynamic paths, fallbacks and destructuring.',
    aliases: ['get property', 'property access', 'nested property', 'optional chaining', 'object get', 'user id', 'author username'],
    examples: ['Connect a Message and read author.username.', 'Read data.items[0].name from an HTTP response.'],
  }),
  action('property-set', 'Set Property', 'Objects', 'data.setProperty', [pin('object', 'Object', 'any'), pin('path', 'Path', 'string'), pin('value', 'Value', 'any')], [
    f('path', 'Property path', 'text', { default: 'key' }), f('value', 'Value', 'json'), checkbox('create', 'Create missing objects', true),
  ], { outputs: [pin('object', 'Object', 'object')], aliases: ['set object property'] }),
  action('property-delete', 'Delete Property', 'Objects', 'data.deleteProperty', [pin('object', 'Object', 'any'), pin('path', 'Path', 'string')], [
    f('path', 'Property path', 'text', { default: 'key' }),
  ], { outputs: [pin('object', 'Object', 'object'), pin('deleted', 'Deleted', 'boolean')], aliases: ['delete object property'] }),

  /* ------------------------------------------------------------------- dates */
  data('date-op', 'Date & Time', 'Dates', 'data.date', [pin('value', 'Result', 'any'), pin('timestamp', 'Timestamp', 'number')], [
    select('operation', 'Operation', ['now', 'format', 'parse', 'add', 'subtract', 'difference', 'unix', 'discord', 'startOf', 'endOf'], 'now'),
    f('input', 'Input date (ISO, ms, now)', 'text'), f('amount', 'Amount', 'number', { default: 0 }),
    select('unit', 'Unit', ['seconds', 'minutes', 'hours', 'days', 'weeks', 'months', 'years'], 'days'),
    select('format', 'Format', ['iso', 'date', 'time', 'datetime', 'relative', 'unix', 'R', 'f', 'F', 'd', 'D', 't', 'T'], 'iso'),
    f('timezone', 'Timezone (IANA, blank = host)', 'text'),
  ], {
    inputs: [pin('input', 'Input date', 'string'), pin('amount', 'Amount', 'number')],
    aliases: ['current timestamp', 'current date', 'format date', 'parse date', 'add time', 'time difference', 'unix timestamp', 'discord timestamp', 'timezone'],
  }),

  /* -------------------------------------------------------------- components */
  data('text-input', 'Text Input', 'Components', 'component.textInput', [pin('component', 'Text input', 'Component')], [
    f('label', 'Label', 'text', { default: 'Your answer' }), f('customId', 'Custom id', 'text', { default: 'answer' }),
    select('style', 'Style', ['Short', 'Paragraph'], 'Short'), f('placeholder', 'Placeholder', 'text'),
    f('value', 'Pre-filled value', 'text'), f('minLength', 'Min length', 'number', { default: 0 }), f('maxLength', 'Max length', 'number', { default: 4000 }),
    checkbox('required', 'Required', true),
  ], { aliases: ['modal input', 'text field'] }),
  data('component-v2', 'Components V2', 'Components', 'component.v2', [pin('component', 'Component', 'Component')], [
    select('kind', 'Kind', ['container', 'text-display', 'separator', 'section', 'thumbnail', 'media-gallery', 'file'], 'text-display'),
    f('content', 'Content', 'textarea', { rows: 2 }), f('url', 'Media URL', 'text'), f('spoiler', 'Spoiler', 'checkbox', { default: false }),
    f('accent', 'Accent colour', 'color', { default: '#6366f1' }),
  ], { aliases: ['components v2', 'container'], errors: ['Requires discord.js support for Components V2; falls back to raw JSON.'] }),
  data('embed-builder', 'Embed Builder', 'Components', 'embed.create', [pin('embed', 'Embed', 'Embed')], [
    f('title', 'Title', 'text'), f('description', 'Description', 'textarea', { rows: 3 }),
    f('color', 'Colour', 'color', { default: '#6366f1' }), f('url', 'URL', 'text'),
    f('image', 'Image URL', 'text'), f('thumbnail', 'Thumbnail URL', 'text'), f('footer', 'Footer', 'text'),
    f('fields', 'Fields [{name,value,inline}]', 'json', { rows: 3, default: [] }),
  ], { inputs: [pin('title', 'Title', 'string'), pin('description', 'Description', 'string')], aliases: ['create embed', 'embed'] }),

  /* ---------------------------------------------------------------- database */
  action('db-find', 'Find Records', 'Database', 'db.find', [pin('filter', 'Filter', 'json')], [
    f('collection', 'Collection', 'text', { default: 'users' }),
    f('sort', 'Sort (e.g. coins:desc)', 'text'), f('limit', 'Limit', 'number', { default: 50, min: 1 }), f('skip', 'Skip / offset', 'number', { default: 0 }),
  ], { outputs: [pin('rows', 'Rows', 'array'), pin('count', 'Count', 'number'), pin('total', 'Total', 'number')], aliases: ['find multiple', 'filter records', 'sort records', 'pagination'] }),
  action('db-create', 'Create Record', 'Database', 'db.set', [pin('key', 'Key', 'string'), pin('value', 'Value', 'json')], [
    f('collection', 'Collection', 'text', { default: 'users' }),
  ], { outputs: [pin('value', 'Value', 'json')], aliases: ['save record', 'insert record', 'create record'] }),
  action('db-update', 'Update Record', 'Database', 'db.update', [pin('key', 'Key', 'string'), pin('patch', 'Patch', 'json')], [
    f('collection', 'Collection', 'text', { default: 'users' }), checkbox('create', 'Create if missing', false),
  ], { outputs: [pin('value', 'Value', 'json')], aliases: ['patch record', 'update record', 'upsert'] }),
  action('db-exists', 'Record Exists', 'Database', 'db.exists', [pin('key', 'Key', 'string')], [
    f('collection', 'Collection', 'text', { default: 'users' }),
  ], { outputs: [pin('exists', 'Exists', 'boolean')], aliases: ['check record exists'] }),
  action('db-count', 'Count Records', 'Database', 'db.count', [pin('filter', 'Filter', 'json')], [
    f('collection', 'Collection', 'text', { default: 'users' }),
  ], { outputs: [pin('count', 'Count', 'number')], aliases: ['count records'] }),
  action('db-increment', 'Increment Field', 'Database', 'db.inc', [pin('key', 'Key', 'string'), pin('field', 'Field', 'string')], [
    f('collection', 'Collection', 'text', { default: 'users' }), f('field', 'Field', 'text', { default: 'coins' }), f('amount', 'Amount', 'number', { default: 1 }),
  ], { outputs: [pin('value', 'New value', 'number'), pin('record', 'Record', 'json')], aliases: ['increment field', 'add coins'] }),
  action('db-decrement', 'Decrement Field', 'Database', 'db.inc', [pin('key', 'Key', 'string'), pin('field', 'Field', 'string')], [
    f('collection', 'Collection', 'text', { default: 'users' }), f('field', 'Field', 'text', { default: 'coins' }), f('amount', 'Amount', 'number', { default: -1 }),
  ], { outputs: [pin('value', 'New value', 'number'), pin('record', 'Record', 'json')], aliases: ['decrement field', 'remove coins'] }),
  action('db-query', 'Parameterized Query', 'Database', 'db.sqlQuery', [pin('params', 'Parameters', 'array')], [
    f('sql', 'SQL (use ? placeholders)', 'textarea', { rows: 4, default: 'SELECT * FROM flow_records WHERE collection = ? LIMIT 10' }),
  ], { outputs: [pin('rows', 'Rows', 'array'), pin('count', 'Count', 'number')], permissions: ['database'], aliases: ['execute query', 'raw sql'], errors: ['Only SELECT/INSERT/UPDATE/DELETE statements are allowed.', 'SQLite backend only.'] }),
  data('db-schema-designer', 'Schema Designer', 'Database', 'db.schemaInfo', [pin('schema', 'Schema', 'object'), pin('ddl', 'DDL', 'string')], [
    f('name', 'Model / table', 'text', { default: 'users' }),
    f('columns', 'Columns [{name,type,primary,nullable}]', 'json', { rows: 4, default: [{ name: 'id', type: 'string', primary: true, nullable: false }, { name: 'name', type: 'string' }, { name: 'createdAt', type: 'date' }] }),
  ], { aliases: ['schema designer', 'define model'], description: 'Describes a persistent model and generates CREATE TABLE DDL you can run with Parameterized Query.' }),

  /* --------------------------------------------------------------------- HTTP */
  action('http-request', 'HTTP Request', 'HTTP', 'http.request', [
    pin('url', 'URL', 'string'), pin('headers', 'Headers', 'json'), pin('body', 'Body', 'any'), pin('query', 'Query params', 'json'),
  ], [
    select('method', 'Method', ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], 'GET'),
    f('url', 'URL', 'text', { placeholder: 'https://api.example.com/data' }), f('headers', 'Headers', 'json', { rows: 2, default: {} }),
    f('query', 'Query parameters', 'json', { rows: 2, default: {} }), f('body', 'Body (JSON)', 'json', { rows: 3 }),
    f('bodyType', 'Body type', 'select', { options: ['json', 'form', 'text'], default: 'json' }),
    f('timeoutMs', 'Timeout (ms)', 'number', { default: 10000, min: 1000 }), f('retries', 'Retries', 'number', { default: 2, min: 0 }),
    f('retryStatus', 'Retry HTTP statuses', 'text', { default: '429,500,502,503,504' }), f('authEnv', 'Bearer token env var', 'text'),
  ], {
    outputs: [pin('status', 'Status', 'number'), pin('ok', 'OK', 'boolean'), pin('body', 'Body', 'any'), pin('headers', 'Headers', 'object'), pin('error', 'Error', 'string')],
    permissions: ['network'], aliases: ['api call', 'fetch url', 'http get', 'http post'],
    errors: ['Private/local addresses are blocked unless FLOW_ALLOW_PRIVATE_HTTP=1.', 'Non-2xx responses set ok=false; retries happen automatically.'],
  }),
  ...[['get', 'GET'], ['post', 'POST'], ['put', 'PUT'], ['patch', 'PATCH'], ['delete', 'DELETE']].map(([type, method]) => action(`http-${type}`, `HTTP ${method}`, 'HTTP', 'http.request', [
    pin('url', 'URL', 'string'), pin('headers', 'Headers', 'json'), pin('body', 'Body', 'any'), pin('query', 'Query params', 'json'),
  ], [
    hidden('method', method), f('url', 'URL', 'text'), f('headers', 'Headers', 'json', { rows: 2, default: {} }),
    f('query', 'Query parameters', 'json', { rows: 2, default: {} }), f('body', 'Body (JSON)', 'json', { rows: 3 }),
    f('timeoutMs', 'Timeout (ms)', 'number', { default: 10000, min: 1000 }), f('retries', 'Retries', 'number', { default: 2, min: 0 }),
    f('authEnv', 'Bearer token env var', 'text'),
  ], {
    outputs: [pin('status', 'Status', 'number'), pin('ok', 'OK', 'boolean'), pin('body', 'Body', 'any'), pin('headers', 'Headers', 'object')],
    permissions: ['network'], aliases: [`http ${type}`, `api ${type}`],
  })),

  /* --------------------------------------------------------------------- AI */
  action('ai-chat', 'AI Chat Completion', 'AI', 'ai.chat', [
    pin('prompt', 'Prompt', 'string'), pin('system', 'System', 'string'), pin('image', 'Image URL', 'string'), pin('history', 'History', 'array'),
  ], [
    f('model', 'Model', 'text', { default: 'gpt-4.1-mini' }), f('temperature', 'Temperature', 'number', { default: 0.7, min: 0, max: 2 }),
    f('maxTokens', 'Max tokens', 'number', { default: 800, min: 1 }), f('memoryKey', 'Conversation key', 'text'),
    f('env', 'API key env var', 'text', { default: 'OPENAI_API_KEY' }), f('baseUrlEnv', 'Base URL env var', 'text', { default: 'OPENAI_BASE_URL' }),
    f('timeoutMs', 'Timeout (ms)', 'number', { default: 30000, min: 1000 }), f('retries', 'Retries', 'number', { default: 2, min: 0 }),
  ], { outputs: [pin('text', 'Text', 'string'), pin('usage', 'Usage', 'json'), pin('model', 'Model', 'string')], permissions: ['ai'], aliases: ['openai', 'chatgpt', 'llm'], errors: ['Missing API key env var.', 'Timeouts and 429s are retried.'] }),
  action('ai-structured', 'AI Structured Output', 'AI', 'ai.json', [pin('prompt', 'Prompt', 'string'), pin('schema', 'Schema', 'json')], [
    f('model', 'Model', 'text', { default: 'gpt-4.1-mini' }), f('schema', 'JSON schema', 'json', { rows: 5, default: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] } }),
    f('env', 'API key env var', 'text', { default: 'OPENAI_API_KEY' }), f('baseUrlEnv', 'Base URL env var', 'text', { default: 'OPENAI_BASE_URL' }),
    f('timeoutMs', 'Timeout (ms)', 'number', { default: 30000, min: 1000 }), f('retries', 'Retries', 'number', { default: 2, min: 0 }),
  ], { outputs: [pin('value', 'Value', 'json'), pin('valid', 'Valid JSON', 'boolean'), pin('raw', 'Raw text', 'string')], permissions: ['ai'], aliases: ['structured json', 'json mode'] }),
  action('ai-history', 'Conversation History', 'AI', 'ai.memory', [pin('text', 'Text', 'string')], [
    f('key', 'Conversation key', 'text', { default: 'default' }), f('limit', 'Messages to keep', 'number', { default: 20, min: 2 }),
    select('mode', 'Mode', ['append', 'read', 'clear'], 'append'),
  ], { outputs: [pin('messages', 'Messages', 'array')], permissions: ['ai'], aliases: ['chat memory', 'conversation history'] }),

  /* -------------------------------------------------------------------- music */
  action('music-join', 'Join Voice Channel', 'Music', 'music.join', [pin('channel', 'Voice channel', 'Channel')], [], { aliases: ['connect voice'], permissions: ['voice'] }),
  action('music-leave', 'Leave Voice Channel', 'Music', 'music.leave', [], [], { aliases: ['disconnect voice'], permissions: ['voice'] }),
  action('music-search', 'Search Tracks', 'Music', 'music.search', [pin('query', 'Query', 'string')], [
    select('source', 'Source', ['ytsearch', 'youtube', 'soundcloud', 'spotify'], 'ytsearch'),
  ], { outputs: [pin('tracks', 'Tracks', 'array'), pin('track', 'First track', 'object')], permissions: ['voice'], aliases: ['find song', 'youtube search'] }),
  action('music-play', 'Play Track', 'Music', 'music.play', [pin('track', 'Track', 'object'), pin('channel', 'Voice channel', 'Channel')], [
    checkbox('queue', 'Add to queue if playing', true),
  ], { permissions: ['voice'], aliases: ['play song', 'start music'] }),
  ...['pause', 'resume', 'skip', 'stop', 'clear'].map((verb) => action(`music-${verb}`, `${verb[0].toUpperCase()}${verb.slice(1)} Music`, 'Music', 'music.queue', [], [
    hidden('action', verb === 'clear' ? 'clear' : verb),
  ], { aliases: [`${verb} music`, `${verb} track`], permissions: ['voice'], outputs: [pin('queue', 'Queue', 'array')] })),
  action('music-seek', 'Seek Track', 'Music', 'music.queue', [pin('positionMs', 'Position (ms)', 'number')], [
    hidden('action', 'seek'), f('value', 'Position (ms)', 'number', { default: 0 }),
  ], { aliases: ['seek'], permissions: ['voice'] }),
  action('music-volume', 'Set Volume', 'Music', 'music.queue', [pin('volume', 'Volume', 'number')], [
    hidden('action', 'volume'), f('value', 'Volume (0-1000)', 'number', { default: 100, min: 0, max: 1000 }),
  ], { aliases: ['volume'], permissions: ['voice'] }),
  action('music-shuffle', 'Shuffle Queue', 'Music', 'music.queue', [], [hidden('action', 'shuffle')], { aliases: ['shuffle'], permissions: ['voice'] }),
  action('music-loop', 'Loop', 'Music', 'music.queue', [pin('mode', 'Mode', 'string')], [
    hidden('action', 'loop'), select('value', 'Mode', ['off', 'track', 'queue'], 'track'),
  ], { aliases: ['loop track', 'loop queue'], permissions: ['voice'] }),
  action('music-queue-add', 'Add Track to Queue', 'Music', 'music.queueAdd', [pin('track', 'Track', 'object')], [], { aliases: ['queue track'], permissions: ['voice'], outputs: [pin('queue', 'Queue', 'array')] }),
  action('music-queue-remove', 'Remove Track from Queue', 'Music', 'music.queueRemove', [pin('index', 'Index', 'number')], [f('index', 'Index', 'number', { default: 0 })], { aliases: ['remove track'], permissions: ['voice'] }),
  action('music-queue-clear', 'Clear Queue', 'Music', 'music.queueClear', [], [], { aliases: ['empty queue'], permissions: ['voice'] }),
  data('music-current', 'Current Track', 'Music', 'music.current', [pin('track', 'Track', 'object'), pin('title', 'Title', 'string'), pin('author', 'Author', 'string'), pin('length', 'Length (ms)', 'number'), pin('position', 'Position (ms)', 'number')], [], { aliases: ['now playing'], permissions: ['voice'] }),
  data('music-metadata', 'Track Metadata', 'Music', 'music.metadata', [pin('title', 'Title', 'string'), pin('author', 'Author', 'string'), pin('length', 'Length (ms)', 'number'), pin('uri', 'URI', 'string'), pin('identifier', 'Identifier', 'string'), pin('artwork', 'Artwork URL', 'string')], [], { inputs: [pin('track', 'Track', 'object')], aliases: ['track info'] }),

  /* ------------------------------------------------------------------ testing */
  data('mock-event', 'Mock Event', 'Testing', 'test.mock', [pin('payload', 'Payload', 'object')], [
    f('payload', 'Mock payload', 'json', { rows: 4, default: { user: { id: '1', username: 'tester' }, content: 'hello' } }),
  ], { aliases: ['mock data', 'test event'] }),
  action('test-assert', 'Test Assertion', 'Testing', 'test.assert', [pin('actual', 'Actual', 'any'), pin('expected', 'Expected', 'any')], [
    f('message', 'Description', 'text', { default: 'value matches' }),
  ], { aliases: ['assert equal', 'test'] }),
];
