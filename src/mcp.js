import express from 'express';
import { nanoid } from 'nanoid';
import { Op } from 'sequelize';
import { FileRecord, DocVersion, Folder, Template, FormResponse, StudioCommand, StudioSnapshot, MotionAsset, MotionJob, sequelize, getSettings } from './db.js';
import { validateCommand, applyCommandToContent } from './studio.js';
import { KIND_BY_ID, TEMPLATES, buildContent } from './templates.js';
import { blankScript, normalizeFlow, flowId } from '../public/flow/schema.mjs';
import { NODE_LIBRARY, NODE_BY_TYPE, docsFor, searchNodeDefs } from '../public/flow/nodes.mjs';
import { canConnect } from '../public/flow/types.mjs';
import { redactFlowSecrets, scanFlowSecrets } from '../public/flow/secrets.mjs';
import { compileFlow, renderExport, validateFlow } from './flow/compiler.js';
import { buildPdfTemplate } from './pdfTemplates.js';
import { newProject, normalizeProject, applyEdits, timelineDuration, TICKS } from '../public/motion/schema.mjs';
import { loadMotionProject, ingestFile, assetJson } from './motion/assets.js';
import { enqueueJob, renderStill } from './motion/render.js';
import { capabilities } from './motion/ffmpeg.js';
import { createStoredFile } from './motion/assets.js';
import {
  normalizeProject as normalizeMusicProject, projectEndBeat as musicEndBeat,
} from '../public/music/schema.mjs';
import { exportMidi as exportMusicMidi, importMidiIntoProject, parseMidi } from '../public/music/midi.mjs';
import { applyMusicEdits, generateIntoProject } from './music/edit.js';
import {
  enqueueMusicExport, renderMusicProject, musicToMotion, musicToGame, MUSIC_FORMATS, jobJson,
} from './music/render.js';
import { recordEvent } from './analytics.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const MAX_CONTENT = 12 * 1024 * 1024;
const MAX_LIMIT = 100;
const PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_VERSIONS = new Set([PROTOCOL_VERSION, '2025-03-26', '2025-11-25']);
const READ_TOOLS = new Set([
  'whoami',
  'list_documents',
  'get_document',
  'list_versions',
  'get_version',
  'list_folders',
  'list_templates',
  'search_documents',
  'list_form_responses',
  'studio_list_projects',
  'studio_get_scene',
  'studio_list_commands',
  'flow_list_templates',
  'flow_get_project',
  'flow_compile',
  'flow_export',
  'flow_list_nodes',
  'flow_get_node',
  'flow_validate',
  'motion_list_projects',
  'motion_get_project',
  'motion_list_media',
  'motion_job_status',
  'motion_history',
  'motion_capture_frame',
  'music_list_projects',
  'music_get_project',
  'music_job_status',
  'music_history',
]);

class ToolError extends Error {}
class ProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function canAccess(file, user) {
  return !!user && (user.role === 'admin' || file.ownerId === user.id);
}

function parseContent(file) {
  try {
    return JSON.parse(file.content || '{}');
  } catch {
    return {};
  }
}

function defaultName(kind) {
  const label = KIND_BY_ID.get(kind)?.label || 'Document';
  return `${label} ${new Date().toISOString().slice(0, 10)}`;
}

function assertContentObject(content) {
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    throw new ToolError('content must be a JSON object');
  }
  // Editor JSON is shallow by design. Reject pathological nesting before
  // JSON.stringify or the database sees it; an iterative walk cannot blow the
  // JS stack on hostile input.
  const stack = [{ value: content, depth: 0 }];
  const seen = new WeakSet();
  while (stack.length) {
    const { value, depth } = stack.pop();
    if (depth > 100) throw new ToolError('content is too deeply nested');
    if (!value || typeof value !== 'object') continue;
    if (seen.has(value)) continue;
    seen.add(value);
    for (const child of Object.values(value)) {
      stack.push({ value: child, depth: depth + 1 });
    }
  }
}

function serializedSize(content) {
  assertContentObject(content);
  let serialized;
  try {
    serialized = JSON.stringify(content);
  } catch {
    throw new ToolError('content must be JSON serializable');
  }
  if (Buffer.byteLength(serialized) > MAX_CONTENT) throw new ToolError('document content is too large');
  return serialized;
}

function parseTemplateContent(tpl) {
  try {
    const content = JSON.parse(tpl.content);
    assertContentObject(content);
    return content;
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError('template content is invalid');
  }
}

function docMeta(file) {
  return {
    id: file.id,
    filename: file.filename,
    kind: file.kind,
    version: Number(file.version) || 0,
    isPublic: !!file.isPublic,
    starred: !!file.starred,
    folderId: file.folderId || null,
    updatedAt: file.updatedAt,
    createdAt: file.createdAt,
    url: `/edit/${file.id}`,
    exportUrl: `/export/${file.id}`,
  };
}

async function loadDoc(id, user) {
  if (typeof id !== 'string' || !id.trim()) throw new ToolError('id is required');
  const file = await FileRecord.findByPk(id.trim());
  // A foreign id and a nonexistent id intentionally have the same result.
  if (!file || file.kind === 'file' || !canAccess(file, user)) throw new ToolError('document not found');
  return file;
}

async function snapshot(file, userId) {
  // Creating a document already snapshots v1. Do not append the same
  // (fileId, version) again when its first edit snapshots the same revision.
  const existing = await DocVersion.findOne({
    where: { fileId: file.id, version: file.version },
    attributes: ['id'],
  });
  if (!existing) {
    await DocVersion.create({
      fileId: file.id,
      version: file.version,
      content: file.content || '{}',
      createdBy: userId || null,
    });
  }
  const old = await DocVersion.findAll({
    where: { fileId: file.id },
    order: [['id', 'DESC']],
    offset: 25,
    attributes: ['id'],
  });
  if (old.length) await DocVersion.destroy({ where: { id: { [Op.in]: old.map((o) => o.id) } } });
}

async function saveFlowProject(file, content, expectedVersion, ctx) {
  const serialized = serializedSize(content);
  const incoming = Number(expectedVersion) || 0;
  const expected = incoming || file.version;
  if (incoming && incoming !== file.version) throw new ToolError(`version conflict: current version is ${file.version}`);
  const [affected] = await FileRecord.update(
    { content: serialized, size: Buffer.byteLength(serialized), version: sequelize.literal('version + 1'), updatedAt: new Date() },
    { where: { id: file.id, version: expected } },
  );
  if (!affected) {
    const latest = await FileRecord.findByPk(file.id, { attributes: ['version'] });
    throw new ToolError(latest ? `version conflict: current version is ${latest.version}` : 'document not found');
  }
  await snapshot(file, ctx.user.id);
  await file.reload();
  recordEvent(ctx.req, 'edit', { fileId: file.id });
  return file;
}


async function loadMusicProject(id, user) {
  const file = await loadDoc(id, user);
  if (file.kind !== 'music') throw new ToolError('document is not a music project');
  file.accessRole = 'owner';
  return file;
}

async function saveMusicProject(file, content, expectedVersion, ctx) {
  const normalized = normalizeMusicProject(content);
  const serialized = serializedSize(normalized);
  const incoming = Number(expectedVersion) || 0;
  if (incoming && incoming !== file.version) throw new ToolError(`version conflict: current version is ${file.version}`);
  const [affected] = await FileRecord.update(
    { content: serialized, size: Buffer.byteLength(serialized), version: sequelize.literal('version + 1'), updatedAt: new Date() },
    { where: { id: file.id, version: file.version } },
  );
  if (!affected) {
    const latest = await FileRecord.findByPk(file.id, { attributes: ['version'] });
    throw new ToolError(latest ? `version conflict: current version is ${latest.version}` : 'project not found');
  }
  await snapshot(file, ctx.user.id);
  await file.reload();
  recordEvent(ctx.req, 'edit', { fileId: file.id });
  return file;
}

function flowScriptOf(content, scriptId) {
  if (!scriptId) return content.scripts[0] || null;
  return content.scripts.find((script) => script.id === scriptId) || null;
}

function flowPinOf(node, pinId) {
  const def = NODE_BY_TYPE.get(node.type);
  if (!def) return null;
  return [...(def.inputs || []), ...(def.outputs || [])].find((pin) => pin.id === pinId) || null;
}

function flowSummary(def) {
  const doc = docsFor(def);
  return { type: def.type, title: def.title, category: def.category, description: def.description, aliases: doc.aliases.slice(0, 10) };
}

function clampLimit(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_LIMIT) : 50;
}

function contentFor(kind, templateId) {
  if (templateId) {
    if (String(templateId).startsWith('custom:')) return null;
    return kind === 'pdf' ? buildPdfTemplate(String(templateId)) : buildContent(String(templateId), kind);
  }
  return kind === 'pdf' ? buildPdfTemplate('pdf-blank') : buildContent(null, kind);
}

const tools = [
  {
    name: 'whoami',
    description: 'Return the authenticated Cascade user and API-key scope. Never returns key material.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'list_documents',
    description: 'List workspace documents owned by the authenticated user. Does not return blobs.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: [...KIND_BY_ID.keys()] },
        folderId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT },
      },
    },
  },
  {
    name: 'get_document',
    description: 'Read a workspace document and its editor JSON. Only the owner (or an admin) can read it.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', minLength: 1 } },
      required: ['id'],
    },
  },
  {
    name: 'list_versions',
    description: 'List saved versions of an owned workspace document.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', minLength: 1 } },
      required: ['id'],
    },
  },
  {
    name: 'get_version',
    description: 'Read one saved version of an owned workspace document.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', minLength: 1 }, version: { type: 'integer', minimum: 1 } },
      required: ['id', 'version'],
    },
  },
  {
    name: 'create_document',
    description: 'Create a doc, sheet, deck, pdf, board, form, or code workspace document owned by the caller.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: [...KIND_BY_ID.keys()] },
        name: { type: 'string', maxLength: 120 },
        templateId: { type: 'string' },
        folderId: { type: 'string' },
        isPublic: { type: 'boolean' },
        content: { type: 'object' },
      },
      required: ['kind'],
    },
  },
  {
    name: 'update_document',
    description: 'Replace an owned document editor JSON with optimistic version checking and version history.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        content: { type: 'object' },
        version: { type: 'integer', minimum: 1 },
        force: { type: 'boolean' },
      },
      required: ['id', 'content'],
    },
  },
  {
    name: 'list_folders',
    description: 'List folders owned by the caller, including how many documents each contains.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'create_folder',
    description: 'Create a folder for organizing the caller\'s workspace documents.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { name: { type: 'string', minLength: 1, maxLength: 80 } },
      required: ['name'],
    },
  },
  {
    name: 'update_document_metadata',
    description: 'Rename, star, move, or publish/share an owned document without replacing its content.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        name: { type: 'string', minLength: 1, maxLength: 120 },
        folderId: { type: ['string', 'null'], maxLength: 36 },
        isPublic: { type: 'boolean' },
        starred: { type: 'boolean' },
      },
      required: ['id'],
    },
  },
  {
    name: 'restore_version',
    description: 'Restore an owned document to a saved version, creating a new current version.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        version: { type: 'integer', minimum: 1 },
      },
      required: ['id', 'version'],
    },
  },
  {
    name: 'duplicate_document',
    description: 'Copy an owned document into a new private document owned by the caller.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        name: { type: 'string', minLength: 1, maxLength: 120 },
      },
      required: ['id'],
    },
  },
  {
    name: 'delete_document',
    description: 'Permanently delete an owned document and its versions. Requires confirm: true.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        confirm: { type: 'boolean' },
      },
      required: ['id', 'confirm'],
    },
  },
  {
    name: 'search_documents',
    description: 'Search the caller\'s owned document names and editor JSON, returning metadata and a plain-text snippet.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 100 },
        kind: { type: 'string', enum: [...KIND_BY_ID.keys()] },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_templates',
    description: 'List built-in and caller-owned custom templates. Use the returned id with create_document.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { kind: { type: 'string', enum: [...KIND_BY_ID.keys()] } },
    },
  },
  {
    name: 'flow_list_templates',
    description: 'List built-in Cascade Flow Discord bot templates. Use the id with create_document and kind flow.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'flow_get_project',
    description: 'Read an owned Flow bot project, its scripts, entry nodes, validation diagnostics and project settings. Secrets never appear in the export graph.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] },
  },
  {
    name: 'flow_compile',
    description: 'Compile an owned Flow project to JavaScript with node-linked diagnostics. Set include_code for the generated single-file bot source.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { id: { type: 'string', minLength: 1 }, include_code: { type: 'boolean' } },
      required: ['id'],
    },
  },
  {
    name: 'flow_export',
    description: 'Build the single-file or modular export for an owned Flow project and list every generated file. Set include_files for file contents. Compiler errors block export.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { id: { type: 'string', minLength: 1 }, mode: { type: 'string', enum: ['single', 'modular'] }, include_files: { type: 'boolean' } },
      required: ['id'],
    },
  },
  {
    name: 'flow_create_script',
    description: 'Add a new command, event, module or main script with a typed entry node to an owned Flow project. Returns the new version for optimistic updates.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        name: { type: 'string', minLength: 1, maxLength: 80 },
        type: { type: 'string', enum: ['main', 'command', 'event', 'module'] },
        event: { type: 'string' },
        commandName: { type: 'string', maxLength: 32 },
        commandDescription: { type: 'string', maxLength: 100 },
        commandKind: { type: 'string', enum: ['slash', 'prefix', 'user', 'message'] },
        version: { type: 'integer', minimum: 1 },
      },
      required: ['id', 'name', 'type'],
    },
  },
  {
    name: 'flow_list_nodes',
    description: 'Search the authoritative Cascade Flow node registry. Returns type ids, titles, categories, descriptions and aliases. Use a returned type with flow_add_node.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        query: { type: 'string', maxLength: 100 },
        category: { type: 'string', maxLength: 60 },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
  },
  {
    name: 'flow_get_node',
    description: 'Read one Flow node definition with typed inputs, outputs, configuration fields, permissions, intents, examples and errors.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { type: { type: 'string', minLength: 1 } }, required: ['type'] },
  },
  {
    name: 'flow_validate',
    description: 'Validate an owned Flow project without compiling it. Returns node-linked diagnostics and a summary per script.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] },
  },
  {
    name: 'flow_add_node',
    description: 'Add a registry node to a Flow script. Validates the node type and required fields, then returns the new node id and document version.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        scriptId: { type: 'string', minLength: 1 },
        type: { type: 'string', minLength: 1 },
        x: { type: 'number' }, y: { type: 'number' },
        config: { type: 'object', additionalProperties: true },
        version: { type: 'integer', minimum: 1 },
      },
      required: ['id', 'type'],
    },
  },
  {
    name: 'flow_update_node',
    description: 'Update a node config or position by merging config keys. Returns the updated node and version.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        scriptId: { type: 'string' },
        nodeId: { type: 'string', minLength: 1 },
        config: { type: 'object', additionalProperties: true },
        x: { type: 'number' }, y: { type: 'number' },
        version: { type: 'integer', minimum: 1 },
      },
      required: ['id', 'nodeId'],
    },
  },
  {
    name: 'flow_remove_node',
    description: 'Remove a node and every connection attached to it. Returns the removed node id and version.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 }, scriptId: { type: 'string' },
        nodeId: { type: 'string', minLength: 1 }, version: { type: 'integer', minimum: 1 },
      },
      required: ['id', 'nodeId'],
    },
  },
  {
    name: 'flow_connect',
    description: 'Connect two Flow pins using the same type rules as the visual editor. Rejects execution/data mismatches and incompatible types with an explanation.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 }, scriptId: { type: 'string' },
        fromNode: { type: 'string', minLength: 1 }, fromPin: { type: 'string', minLength: 1 },
        toNode: { type: 'string', minLength: 1 }, toPin: { type: 'string', minLength: 1 },
        version: { type: 'integer', minimum: 1 },
      },
      required: ['id', 'fromNode', 'fromPin', 'toNode', 'toPin'],
    },
  },
  {
    name: 'flow_disconnect',
    description: 'Remove one connection by edge id. Returns the removed edge id and version.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { id: { type: 'string', minLength: 1 }, scriptId: { type: 'string' }, edgeId: { type: 'string', minLength: 1 }, version: { type: 'integer', minimum: 1 } },
      required: ['id', 'edgeId'],
    },
  },
  {
    name: 'flow_create_function',
    description: 'Create a reusable Function script with typed parameters. Call it from graphs with a Call Function node.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        name: { type: 'string', minLength: 1, maxLength: 60 },
        params: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false, properties: { name: { type: 'string' }, type: { type: 'string' }, required: { type: 'boolean' }, description: { type: 'string' } }, required: ['name'] } },
        returns: { type: 'string' },
        version: { type: 'integer', minimum: 1 },
      },
      required: ['id', 'name'],
    },
  },
  {
    name: 'studio_list_projects',
    description: 'List owned Roblox Studio projects with relay/session metadata. Use the returned id with studio_get_scene.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT } } },
  },
  {
    name: 'studio_get_scene',
    description: 'Read the current normalized scene snapshot of an owned Roblox project. The Studio plugin remains the authority for applying changes.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] },
  },
  {
    name: 'studio_list_commands',
    description: 'List recent audited Studio commands for an owned project, including queued, applied and failed states.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT } }, required: ['id'] },
  },
  {
    name: 'studio_queue_command',
    description: 'Queue one supported Roblox change for the connected Studio plugin. Returns a preview when dry_run. Deletes require confirm:true. No arbitrary Luau is executed by the relay.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        kind: { type: 'string', enum: ['create', 'update', 'rename', 'reparent', 'delete', 'script', 'gui'] },
        payload: { type: 'object' },
        dry_run: { type: 'boolean' },
        confirm: { type: 'boolean' },
      },
      required: ['id', 'kind', 'payload'],
    },
  },
  {
    name: 'studio_create_snapshot',
    description: 'Create a labeled backup snapshot of an owned Roblox project before a batch of changes.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', minLength: 1 }, label: { type: 'string', maxLength: 160 } }, required: ['id'] },
  },
  {
    name: 'motion_list_projects',
    description: 'List Cascade Motion video projects owned by the caller (metadata only, no timeline JSON).',
    inputSchema: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT } } },
  },
  {
    name: 'motion_get_project',
    description: 'Read a Motion project timeline: tracks, clips, keyframes, effects, subtitles, markers and media. Use this before editing.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] },
  },
  {
    name: 'motion_create_project',
    description: 'Create a Motion video project with a standard video/overlay/title/subtitle/audio track set.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 120 },
        width: { type: 'integer', minimum: 16, maximum: 7680 },
        height: { type: 'integer', minimum: 16, maximum: 4320 },
        fps: { type: 'number', minimum: 1, maximum: 240 },
      },
      required: ['name'],
    },
  },
  {
    name: 'motion_apply_edits',
    description: 'Transactionally apply structured timeline edits to a Motion project. Operations include add_track, update_track, remove_track, add_clip, move_clip, trim_clip, split_clip, remove_clip, duplicate_clip, set_clip, set_keyframes, add_effect, remove_effect, set_effect_params, add_transition, set_audio, set_color, add_text, add_subtitle, add_marker, remove_marker, set_master, add_composition. Use dryRun to validate without saving. Pass expectedVersion to prevent overwriting a concurrent edit.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        ops: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'object' } },
        dryRun: { type: 'boolean' },
        expectedVersion: { type: 'integer', minimum: 1 },
      },
      required: ['id', 'ops'],
    },
  },
  {
    name: 'motion_list_media',
    description: 'List media already attached to a Motion project plus unused audio/video/image files owned by the caller that can be attached.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] },
  },
  {
    name: 'motion_import_media',
    description: 'Attach an existing Cascade Files audio/video/image file to a Motion project. FFprobe metadata, thumbnail and waveform are generated server-side. Does not modify the source file.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { id: { type: 'string', minLength: 1 }, fileId: { type: 'string', minLength: 1 }, name: { type: 'string', maxLength: 200 } },
      required: ['id', 'fileId'],
    },
  },
  {
    name: 'motion_job_status',
    description: 'Check a Motion export or transcription job, including progress, stage, warnings, error and download URL.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] },
  },
  {
    name: 'motion_history',
    description: 'List saved timeline versions of a Motion project so an agent can inspect or undo changes.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT } }, required: ['id'] },
  },
  {
    name: 'motion_undo',
    description: 'Restore the previous saved version of a Motion project as a new version. This is reversible through history.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', minLength: 1 }, expectedVersion: { type: 'integer', minimum: 1 } }, required: ['id'] },
  },
  {
    name: 'motion_render',
    description: 'Queue a real FFmpeg render of the complete Motion timeline. Output is saved to Cascade Files and the job keeps running if the editor closes. Supports MP4/MOV/WebM/MKV/audio-only, H.264/H.265/VP9/AV1, AAC/Opus/MP3/FLAC/PCM/E-AC-3 and hardware encoders when installed.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        settings: { type: 'object' },
      },
      required: ['id'],
    },
  },
  {
    name: 'motion_capture_frame',
    description: 'Render a PNG frame of the current project at a given timeline tick for visual inspection. Returns an image plus timing metadata.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { id: { type: 'string', minLength: 1 }, time: { type: 'integer', minimum: 0 }, width: { type: 'integer', minimum: 64, maximum: 1920 } },
      required: ['id'],
    },
  },
  {
    name: 'music_list_projects',
    description: 'List Cascade Music Studio projects owned by the caller. Metadata only.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT } },
    },
  },
  {
    name: 'music_get_project',
    description: 'Read an owned Music Studio project: tempo, tracks, instruments, patterns, notes, clips, mixer channels, effects, automation and assets. Use this before editing.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { id: { type: 'string', minLength: 1 } },
      required: ['id'],
    },
  },
  {
    name: 'music_create_project',
    description: 'Create a Music Studio project. Use templateId "music-neon-rain" for a complete song or "music-blank" for a blank project.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 120 },
        bpm: { type: 'number', minimum: 20, maximum: 999 },
        templateId: { type: 'string' },
        isPublic: { type: 'boolean' },
      },
    },
  },
  {
    name: 'music_apply_edits',
    description: 'Transactionally apply structured edits to an owned music project, using the same JSON model as the editor. Operations: set_project, add_track, update_track, remove_track, set_instrument, add_pattern, update_pattern, remove_pattern, add_note, add_notes, set_notes, update_note, remove_note, clear_notes, add_clip, update_clip, remove_clip, add_effect, set_effect, remove_effect, set_mixer, add_automation, set_automation, remove_automation, add_asset, set_loop. Use dryRun to validate, and expectedVersion to avoid overwriting a concurrent edit. Every successful call creates a version that music_undo can restore.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        ops: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'object' } },
        expectedVersion: { type: 'integer', minimum: 1 },
        dryRun: { type: 'boolean' },
      },
      required: ['id', 'ops'],
    },
  },
  {
    name: 'music_generate',
    description: 'Generate musical material with the shared theory engine: drums, chords, bassline, arpeggio or melody. Generators reuse a matching track when possible and add a new pattern (and clip) unless patternId is given. dryRun previews without saving.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        type: { type: 'string', enum: ['drums', 'chords', 'bass', 'arp', 'melody'] },
        trackId: { type: 'string' },
        patternId: { type: 'string' },
        key: { type: 'string', maxLength: 3 },
        scale: { type: 'string', maxLength: 24 },
        style: { type: 'string', maxLength: 40 },
        bars: { type: 'integer', minimum: 1, maximum: 32 },
        octave: { type: 'integer', minimum: 1, maximum: 7 },
        seed: { type: 'integer', minimum: 1, maximum: 999999 },
        bassStyle: { type: 'string', enum: ['root', 'eighths', 'walking'] },
        arpPattern: { type: 'string', enum: ['up', 'down', 'updown'] },
        rate: { type: 'number', minimum: 0.125, maximum: 2 },
        start: { type: 'number', minimum: 0 },
        newTrack: { type: 'boolean' },
        clip: { type: 'boolean' },
        presetId: { type: 'string' },
        expectedVersion: { type: 'integer', minimum: 1 },
        dryRun: { type: 'boolean' },
      },
      required: ['id', 'type'],
    },
  },
  {
    name: 'music_render',
    description: 'Render the full arrangement offline on the server and save it to Cascade Files. Supports WAV, MP3, FLAC, AAC and OGG, optional per-track stems (ZIP), and loop-range rendering. Returns a job id for music_job_status.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        format: { type: 'string', enum: ['wav', 'mp3', 'flac', 'aac', 'ogg'] },
        sampleRate: { type: 'integer', enum: [44100, 48000, 88200, 96000] },
        bitDepth: { type: 'integer', enum: [16, 24, 32] },
        bitrate: { type: 'integer', enum: [128, 192, 256, 320] },
        stems: { type: 'boolean' },
        loopOnly: { type: 'boolean' },
      },
      required: ['id'],
    },
  },
  {
    name: 'music_job_status',
    description: 'Check a Music Studio render job: progress, stage, error and download URL.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { id: { type: 'string', minLength: 1 } },
      required: ['id'],
    },
  },
  {
    name: 'music_import_midi',
    description: 'Import a Standard MIDI File (base64, up to 8 MB) into a music project, creating instruments, tracks, patterns and clips. Runs the same importer as the editor.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        midiBase64: { type: 'string', minLength: 4 },
        expectedVersion: { type: 'integer', minimum: 1 },
        dryRun: { type: 'boolean' },
      },
      required: ['id', 'midiBase64'],
    },
  },
  {
    name: 'music_export_midi',
    description: 'Export the arrangement as a Standard MIDI File and save it to Cascade Files. Audio clips are skipped because MIDI cannot represent audio.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { id: { type: 'string', minLength: 1 } },
      required: ['id'],
    },
  },
  {
    name: 'music_history',
    description: 'List saved versions of an owned music project so an agent can inspect or undo changes.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { id: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT } },
      required: ['id'],
    },
  },
  {
    name: 'music_undo',
    description: 'Restore the previous saved version of a music project as a new version. Reversible through music_history.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { id: { type: 'string', minLength: 1 }, expectedVersion: { type: 'integer', minimum: 1 } },
      required: ['id'],
    },
  },
  {
    name: 'music_to_motion',
    description: 'Render the song and create a Motion video project with the audio on its music track. Returns the new project id and URL.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { id: { type: 'string', minLength: 1 } },
      required: ['id'],
    },
  },
  {
    name: 'music_to_game',
    description: 'Render the song and create a Game Studio project that plays it as music on start. Returns the new project id and URL.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { id: { type: 'string', minLength: 1 } },
      required: ['id'],
    },
  },
  {
    name: 'list_form_responses',
    description: 'Read submissions for an owned form document, including form field definitions. Response IP addresses are never returned.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 1 },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT },
        responseId: { type: 'integer', minimum: 1 },
      },
      required: ['id'],
    },
  },
];

function matchesSchemaType(value, type) {
  if (type === 'null') return value === null;
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return !!value && typeof value === 'object' && !Array.isArray(value);
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === type;
}

// MCP clients rely on the advertised inputSchema. Enforce it at the boundary
// instead of letting unknown properties and wrong JSON types reach handlers,
// where they could be coerced into a different operation than the caller saw.
export function validateToolInput(args, schema) {
  if (args === undefined) args = {};
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'arguments must be an object';
  const properties = schema?.properties || {};
  for (const required of schema?.required || []) {
    if (!(required in args)) return `missing required argument: ${required}`;
  }
  if (schema?.additionalProperties === false) {
    const unknown = Object.keys(args).find((key) => !(key in properties));
    if (unknown) return `unknown argument: ${unknown}`;
  }
  for (const [key, rule] of Object.entries(properties)) {
    if (!(key in args) || args[key] === undefined) continue;
    const value = args[key];
    const types = Array.isArray(rule.type) ? rule.type : rule.type ? [rule.type] : [];
    if (types.length && !types.some((type) => matchesSchemaType(value, type))) {
      if (types.length === 1 && types[0] === 'object') return `${key} must be a JSON object`;
      const expected = types.map((type) => type === 'null' ? 'null' : `${['integer', 'object', 'array'].includes(type) ? 'an' : 'a'} ${type}`).join(' or ');
      return `${key} must be ${expected}`;
    }
    if (typeof value === 'string') {
      if (rule.minLength !== undefined && value.length < rule.minLength) return `${key} is too short`;
      if (rule.maxLength !== undefined && value.length > rule.maxLength) return `${key} is too long`;
    }
    if (typeof value === 'number') {
      if (rule.minimum !== undefined && value < rule.minimum) return `${key} is below the minimum`;
      // Upper bounds such as `limit` are deliberately clamped by the handlers
      // rather than rejected, so older clients asking for 1000 still get 100.
    }
    if (rule.enum && !rule.enum.includes(value)) return `${key} is not an allowed value`;
  }
  return null;
}

const toolByName = new Map(tools.map((tool) => [tool.name, tool]));

/* Cascade AI calls the exact same tool implementations the MCP endpoint exposes,
 * so an assistant-created document is validated and owner-scoped identically to
 * one created by an external MCP client. */
export const mcpTools = tools;

export async function invokeMcpTool(name, args, user, scope = 'full', req = null) {
  // AI tool calls have no Express request of their own; analytics uses this
  // small shim while still attributing the action to the calling user.
  const request = req || {
    path: '/ai',
    user,
    apiKey: null,
    ip: '',
    socket: {},
    get: () => '',
  };
  return callTool(name, args, { user, apiKey: { scope }, req: request });
}

function textResult(value) {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  };
}

function errorResult(message) {
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
  };
}

async function callTool(name, args, ctx) {
  const tool = toolByName.get(name);
  if (!tool) throw new ProtocolError(-32602, 'unknown tool');
  if (ctx.apiKey?.scope === 'read' && !READ_TOOLS.has(name)) {
    return errorResult('API key scope is read-only');
  }
  const schemaError = validateToolInput(args, tool.inputSchema);
  if (schemaError) return errorResult(schemaError);
  const input = args || {};

  try {
    if (name === 'whoami') {
      return textResult({
        user: ctx.user,
        auth: ctx.apiKey ? 'api-key' : 'session',
        scope: ctx.apiKey?.scope || 'full',
      });
    }

    if (name === 'list_documents') {
      if (input.kind && !KIND_BY_ID.has(input.kind)) return errorResult('unknown document kind');
      if (input.folderId) {
        const folder = await Folder.findOne({ where: { id: String(input.folderId), ownerId: ctx.user.id } });
        if (!folder) return errorResult('folder not found');
      }
      const where = { ownerId: ctx.user.id, kind: { [Op.ne]: 'file' } };
      if (input.kind) where.kind = input.kind;
      if (input.folderId) where.folderId = String(input.folderId);
      const files = await FileRecord.findAll({
        where,
        order: [['updatedAt', 'DESC']],
        limit: clampLimit(input.limit),
        attributes: ['id', 'filename', 'kind', 'version', 'isPublic', 'starred', 'folderId', 'updatedAt', 'createdAt'],
      });
      return textResult({ documents: files.map(docMeta) });
    }

    if (name === 'get_document') {
      const file = await loadDoc(input.id, ctx.user);
      const content = parseContent(file);
      return textResult({ document: { ...docMeta(file), content: file.kind === 'flow' ? redactFlowSecrets(content) : content } });
    }

    if (name === 'list_versions') {
      const file = await loadDoc(input.id, ctx.user);
      const versions = await DocVersion.findAll({
        where: { fileId: file.id },
        order: [['id', 'DESC']],
        limit: 25,
        attributes: ['version', 'createdAt', 'createdBy'],
      });
      return textResult({ id: file.id, current: file.version, versions });
    }

    if (name === 'get_version') {
      const file = await loadDoc(input.id, ctx.user);
      const version = Number(input.version);
      if (!Number.isInteger(version) || version < 1) return errorResult('version must be a positive integer');
      const snap = await DocVersion.findOne({
        where: { fileId: file.id, version },
        order: [['id', 'DESC']],
      });
      if (!snap) return errorResult('version not found');
      let content;
      try {
        content = JSON.parse(snap.content);
      } catch {
        return errorResult('version is not valid JSON');
      }
      return textResult({ id: file.id, version: snap.version, content: file.kind === 'flow' ? redactFlowSecrets(content) : content });
    }

    if (name === 'create_document') {
      const kind = String(input.kind || '');
      if (!KIND_BY_ID.has(kind)) return errorResult('unknown document kind');
      if (input.isPublic !== undefined && typeof input.isPublic !== 'boolean') return errorResult('isPublic must be a boolean');
      let folder = null;
      if (input.folderId) {
        folder = await Folder.findOne({ where: { id: String(input.folderId), ownerId: ctx.user.id } });
        if (!folder) return errorResult('folder not found');
      }
      let content;
      if (input.content !== undefined) {
        content = input.content;
        serializedSize(content);
      } else if (input.templateId && String(input.templateId).startsWith('custom:')) {
        const tpl = await Template.findByPk(String(input.templateId).slice(7));
        if (!tpl || tpl.ownerId !== ctx.user.id || tpl.kind !== kind) return errorResult('template not found');
        content = parseTemplateContent(tpl);
      } else {
        content = await contentFor(kind, input.templateId);
      }
      if (!content) content = kind === 'pdf' ? await buildPdfTemplate('pdf-blank') : buildContent(null, kind);
      if (kind === 'flow' && scanFlowSecrets(content).length) return errorResult('Flow projects may not store raw credentials; use an *Env field');
      const serialized = serializedSize(content);
      const name = String(input.name || '').trim().slice(0, 120) || defaultName(kind);
      const file = await FileRecord.create({
        id: nanoid(12),
        slug: nanoid(10),
        filename: name,
        mime: `application/x-cascade-${kind}`,
        size: Buffer.byteLength(serialized),
        ownerId: ctx.user.id,
        ownerName: ctx.user.username,
        isPublic: input.isPublic === true,
        replicas: [],
        content: serialized,
        kind,
        folderId: folder ? folder.id : null,
        template: input.templateId ? String(input.templateId) : null,
        version: 1,
      });
      await snapshot(file, ctx.user.id);
      recordEvent(ctx.req, 'create', { fileId: file.id });
      return textResult({ document: docMeta(file) });
    }

    if (name === 'update_document') {
      const file = await loadDoc(input.id, ctx.user);
      assertContentObject(input.content);
      if (file.kind === 'flow' && scanFlowSecrets(input.content).length) return errorResult('Flow projects may not store raw credentials; use an *Env field');
      const serialized = serializedSize(input.content);
      const incomingVersion = Number(input.version) || 0;
      if (!input.force && incomingVersion && incomingVersion !== file.version) {
        return errorResult(`version conflict: current version is ${file.version}`);
      }
      const changed = serialized !== (file.content || '');
      if (changed) {
        // Compare-and-swap on the version. A concurrent writer must lose its
        // stale write instead of silently replacing a newer revision.
        const expectedVersion = incomingVersion || file.version;
        const where = input.force ? { id: file.id } : { id: file.id, version: expectedVersion };
        const [affected] = await FileRecord.update(
          {
            content: serialized,
            size: Buffer.byteLength(serialized),
            version: sequelize.literal('version + 1'),
            updatedAt: new Date(),
          },
          { where },
        );
        if (!affected) {
          if (input.force) return errorResult('document not found');
          const latest = await FileRecord.findByPk(file.id, { attributes: ['version'] });
          if (!latest) return errorResult('document not found');
          return errorResult(`version conflict: current version is ${latest.version}`);
        }
        // The successful writer snapshots the previous revision. A losing
        // writer never reaches this point, so one stale update creates no
        // history entry or content change.
        await snapshot(file, ctx.user.id);
        await file.reload();
        recordEvent(ctx.req, 'edit', { fileId: file.id });
      }
      return textResult({ id: file.id, version: file.version, changed });
    }

    if (name === 'list_folders') {
      const folders = await Folder.findAll({
        where: { ownerId: ctx.user.id },
        order: [['createdAt', 'DESC']],
      });
      const counts = folders.length
        ? await FileRecord.findAll({
            where: {
              ownerId: ctx.user.id,
              kind: { [Op.ne]: 'file' },
              folderId: { [Op.in]: folders.map((folder) => folder.id) },
            },
            attributes: ['folderId', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
            group: ['folderId'],
            raw: true,
          })
        : [];
      const countByFolder = new Map(counts.map((row) => [row.folderId, Number(row.count)]));
      return textResult({
        folders: folders.map((folder) => ({
          id: folder.id,
          name: folder.name,
          documentCount: countByFolder.get(folder.id) || 0,
          createdAt: folder.createdAt,
        })),
      });
    }

    if (name === 'create_folder') {
      if (typeof input.name !== 'string') return errorResult('name must be a string');
      const folderName = input.name.trim().slice(0, 80);
      if (!folderName) return errorResult('name is required');
      const folder = await Folder.create({
        id: nanoid(12),
        name: folderName,
        ownerId: ctx.user.id,
      });
      return textResult({ folder: { id: folder.id, name: folder.name, createdAt: folder.createdAt } });
    }

    if (name === 'update_document_metadata') {
      const file = await loadDoc(input.id, ctx.user);
      const changes = {};
      if (input.name !== undefined) {
        if (typeof input.name !== 'string') return errorResult('name must be a string');
        const nextName = input.name.trim().slice(0, 120);
        if (!nextName) return errorResult('name cannot be empty');
        changes.filename = nextName;
      }
      if (input.isPublic !== undefined) {
        if (typeof input.isPublic !== 'boolean') return errorResult('isPublic must be a boolean');
        changes.isPublic = input.isPublic;
      }
      if (input.starred !== undefined) {
        if (typeof input.starred !== 'boolean') return errorResult('starred must be a boolean');
        changes.starred = input.starred;
      }
      if (input.folderId !== undefined) {
        if (input.folderId === null || input.folderId === '') {
          changes.folderId = null;
        } else {
          if (typeof input.folderId !== 'string') return errorResult('folderId must be a string or null');
          // For an admin acting on another owner's document, the destination
          // folder must still belong to that document's owner.
          const folder = await Folder.findOne({
            where: { id: input.folderId, ownerId: file.ownerId },
          });
          if (!folder) return errorResult('folder not found');
          changes.folderId = folder.id;
        }
      }
      if (!Object.keys(changes).length) return errorResult('no metadata changes');
      changes.updatedAt = new Date();
      await file.update(changes);
      recordEvent(ctx.req, 'edit', { fileId: file.id });
      return textResult({ document: docMeta(file), changed: true });
    }

    if (name === 'restore_version') {
      const file = await loadDoc(input.id, ctx.user);
      const version = Number(input.version);
      if (!Number.isInteger(version) || version < 1) return errorResult('version must be a positive integer');
      const snap = await DocVersion.findOne({
        where: { fileId: file.id, version },
        order: [['id', 'DESC']],
      });
      if (!snap) return errorResult('version not found');
      // A restore is a write like any other: do not let a concurrent update or
      // another restore be silently overwritten while this one loads history.
      const expectedVersion = file.version;
      const [affected] = await FileRecord.update(
        {
          content: snap.content,
          size: Buffer.byteLength(snap.content),
          version: sequelize.literal('version + 1'),
          updatedAt: new Date(),
        },
        { where: { id: file.id, version: expectedVersion } },
      );
      if (!affected) {
        const latest = await FileRecord.findByPk(file.id, { attributes: ['version'] });
        if (!latest) return errorResult('document not found');
        return errorResult(`version conflict: current version is ${latest.version}`);
      }
      await snapshot(file, ctx.user.id);
      await file.reload();
      recordEvent(ctx.req, 'edit', { fileId: file.id });
      return textResult({ id: file.id, restoredVersion: version, version: file.version });
    }

    if (name === 'duplicate_document') {
      const file = await loadDoc(input.id, ctx.user);
      const copyName = (String(input.name || '').trim().slice(0, 120) || `Copy of ${file.filename}`).slice(0, 120);
      const content = file.content || '{}';
      const copy = await FileRecord.create({
        id: nanoid(12),
        slug: nanoid(10),
        filename: copyName,
        mime: file.mime,
        size: Buffer.byteLength(content),
        ownerId: ctx.user.id,
        ownerName: ctx.user.username,
        isPublic: false,
        starred: false,
        replicas: [],
        content,
        kind: file.kind,
        // An admin duplicating another owner's document must not attach the
        // copy to a folder the caller cannot own.
        folderId: file.ownerId === ctx.user.id ? file.folderId : null,
        template: file.template,
        version: 1,
      });
      await snapshot(copy, ctx.user.id);
      recordEvent(ctx.req, 'create', { fileId: copy.id });
      return textResult({ document: docMeta(copy), sourceId: file.id });
    }

    if (name === 'delete_document') {
      if (input.confirm !== true) return errorResult('confirm must be true to delete a document');
      const file = await loadDoc(input.id, ctx.user);
      await sequelize.transaction(async (transaction) => {
        await DocVersion.destroy({ where: { fileId: file.id }, transaction });
        await FormResponse.destroy({ where: { fileId: file.id }, transaction });
        await file.destroy({ transaction });
      });
      return textResult({ id: file.id, deleted: true });
    }

    if (name === 'search_documents') {
      if (typeof input.query !== 'string') return errorResult('query must be a string');
      if (input.query.length > 200) return errorResult('query is too long');
      const query = input.query.trim().slice(0, 100);
      if (!query) return errorResult('query is required');
      if (input.kind && !KIND_BY_ID.has(input.kind)) return errorResult('unknown document kind');
      const where = {
        ownerId: ctx.user.id,
        kind: input.kind || { [Op.ne]: 'file' },
        [Op.or]: [
          { filename: { [Op.like]: `%${query}%` } },
          { content: { [Op.like]: `%${query}%` } },
        ],
      };
      const files = await FileRecord.findAll({
        where,
        order: [['updatedAt', 'DESC']],
        limit: clampLimit(input.limit),
        attributes: ['id', 'filename', 'kind', 'version', 'isPublic', 'starred', 'folderId', 'updatedAt', 'createdAt', 'content'],
      });
      return textResult({
        query,
        documents: files.map((file) => {
          const searchable = (() => {
            if (file.kind !== 'flow') return file.content || '';
            try { return JSON.stringify(redactFlowSecrets(JSON.parse(file.content || '{}'))); } catch { return ''; }
          })();
          const plain = String(searchable)
            .replace(/<[^>]+>/g, ' ')
            .replace(/\\[nrt]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          const idx = plain.toLowerCase().indexOf(query.toLowerCase());
          return {
            ...docMeta(file),
            snippet: idx >= 0 ? plain.slice(Math.max(0, idx - 60), idx + 120) : plain.slice(0, 160),
          };
        }),
      });
    }

    if (name === 'list_templates') {
      if (input.kind && !KIND_BY_ID.has(input.kind)) return errorResult('unknown document kind');
      const builtins = TEMPLATES
        .filter((template) => !input.kind || template.kind === input.kind)
        .map(({ id, name, kind, category, description }) => ({ id, name, kind, category, description, custom: false }));
      const custom = await Template.findAll({
        where: { ownerId: ctx.user.id, ...(input.kind ? { kind: input.kind } : {}) },
        order: [['createdAt', 'DESC']],
        attributes: ['id', 'name', 'kind', 'category'],
      });
      return textResult({
        templates: [
          ...builtins,
          ...custom.map((template) => ({
            id: `custom:${template.id}`,
            name: template.name,
            kind: template.kind,
            category: template.category,
            custom: true,
          })),
        ],
      });
    }

    if (name === 'flow_list_templates') {
      return textResult({
        templates: TEMPLATES.filter((t) => t.kind === 'flow').map(({ id, name, category, description }) => ({ id, name, category, description })),
      });
    }

    if (name === 'flow_get_project') {
      const file = await loadDoc(input.id, ctx.user);
      if (file.kind !== 'flow') return errorResult('not a Flow project');
      const content = normalizeFlow(redactFlowSecrets(parseContent(file)));
      const validation = validateFlow(content);
      return textResult({
        project: docMeta(file),
        settings: {
          name: content.project.name, prefix: content.project.prefix, database: content.project.database,
          intents: content.project.intents, partials: content.project.partials, lavalink: content.project.lavalink,
        },
        scripts: content.scripts.map((s) => ({
          id: s.id, name: s.name, type: s.type, enabled: s.enabled, event: s.event, command: s.command,
          imports: s.imports, exports: s.exports,
          nodes: s.graph.nodes.map((n) => ({ id: n.id, type: n.type, x: n.x, y: n.y, config: n.config })),
          edges: s.graph.edges,
        })),
        diagnostics: validation.diagnostics,
      });
    }

    if (name === 'flow_compile') {
      const file = await loadDoc(input.id, ctx.user);
      if (file.kind !== 'flow') return errorResult('not a Flow project');
      const result = compileFlow(parseContent(file));
      return textResult({
        ok: result.ok,
        diagnostics: result.diagnostics,
        stats: result.stats || null,
        scripts: result.scripts || [],
        ...(input.include_code && result.code ? { code: result.code } : {}),
      });
    }

    if (name === 'flow_export') {
      const file = await loadDoc(input.id, ctx.user);
      if (file.kind !== 'flow') return errorResult('not a Flow project');
      const exported = renderExport(parseContent(file));
      if (!exported.ok) return textResult({ ok: false, diagnostics: exported.diagnostics });
      const mode = input.mode || 'single';
      const files = mode === 'modular' ? exported.modular : exported.single.files;
      return textResult({
        ok: true,
        mode,
        stats: exported.stats,
        files: Object.entries(files).map(([path, content]) => ({
          path,
          bytes: Buffer.byteLength(String(content)),
          ...(input.include_files ? { content: String(content) } : {}),
        })),
        diagnostics: exported.diagnostics,
      });
    }

    if (name === 'flow_create_script') {
      const file = await loadDoc(input.id, ctx.user);
      if (file.kind !== 'flow') return errorResult('not a Flow project');
      const content = normalizeFlow(parseContent(file));
      const script = blankScript(undefined, String(input.name).trim(), input.type);
      if (input.event) script.event = String(input.event).slice(0, 80);
      if (input.type === 'command') {
        script.command = {
          ...script.command,
          name: String(input.commandName || input.name).toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 32) || 'command',
          description: String(input.commandDescription || `The ${input.name} command`).slice(0, 100),
          kind: input.commandKind || 'slash',
        };
      }
      content.scripts.push(script);
      const serialized = serializedSize(content);
      const incomingVersion = Number(input.version) || 0;
      const expectedVersion = incomingVersion || file.version;
      if (incomingVersion && incomingVersion !== file.version) return errorResult(`version conflict: current version is ${file.version}`);
      const [affected] = await FileRecord.update(
        { content: serialized, size: Buffer.byteLength(serialized), version: sequelize.literal('version + 1'), updatedAt: new Date() },
        { where: { id: file.id, version: expectedVersion } },
      );
      if (!affected) {
        const latest = await FileRecord.findByPk(file.id, { attributes: ['version'] });
        return errorResult(latest ? `version conflict: current version is ${latest.version}` : 'document not found');
      }
      await snapshot(file, ctx.user.id);
      await file.reload();
      recordEvent(ctx.req, 'edit', { fileId: file.id });
      return textResult({ created: true, script: { id: script.id, name: script.name, type: script.type, entry: script.graph.nodes[0]?.id || null }, version: file.version });
    }

    if (name === 'flow_list_nodes') {
      const query = String(input.query || '').trim();
      const all = query
        ? searchNodeDefs(query, { limit: clampLimit(input.limit || 60), category: input.category || '' })
        : NODE_LIBRARY.filter((def) => !def.hidden && (!input.category || def.category === input.category)).slice(0, clampLimit(input.limit || 60));
      return textResult({ count: all.length, nodes: all.map(flowSummary) });
    }

    if (name === 'flow_get_node') {
      const def = NODE_BY_TYPE.get(String(input.type));
      if (!def) return errorResult(`unknown node type: ${input.type}`);
      return textResult(docsFor(def));
    }

    if (name === 'flow_validate') {
      const file = await loadDoc(input.id, ctx.user);
      if (file.kind !== 'flow') return errorResult('not a Flow project');
      const validation = validateFlow(parseContent(file));
      return textResult({
        ok: validation.ok,
        diagnostics: validation.diagnostics,
        errors: validation.errors.length,
        warnings: validation.diagnostics.filter((d) => d.severity === 'warning').length,
        scripts: validation.project.scripts.map((script) => ({ id: script.id, name: script.name, type: script.type, nodes: script.graph.nodes.length, edges: script.graph.edges.length })),
      });
    }

    if (name === 'flow_add_node') {
      const file = await loadDoc(input.id, ctx.user);
      if (file.kind !== 'flow') return errorResult('not a Flow project');
      const def = NODE_BY_TYPE.get(String(input.type));
      if (!def) return errorResult(`unknown node type: ${input.type}; call flow_list_nodes first`);
      const content = normalizeFlow(parseContent(file));
      const script = flowScriptOf(content, input.scriptId);
      if (!script) return errorResult('script not found');
      const config = input.config && typeof input.config === 'object' ? input.config : {};
      for (const field of def.fields || []) {
        const value = config[field.key] ?? field.default;
        if (field.required && (value === undefined || value === null || String(value).trim() === '')) return errorResult(`required field “${field.key}” is missing`);
      }
      const node = { id: flowId('n'), type: def.type, x: Number(input.x) || 0, y: Number(input.y) || 0, config };
      script.graph.nodes.push(node);
      if (scanFlowSecrets(content).length) return errorResult('Flow projects may not store raw credentials; use an *Env field');
      await saveFlowProject(file, content, input.version, ctx);
      return textResult({ added: true, node: { ...node, title: def.title }, scriptId: script.id, version: file.version });
    }

    if (name === 'flow_update_node') {
      const file = await loadDoc(input.id, ctx.user);
      if (file.kind !== 'flow') return errorResult('not a Flow project');
      const content = normalizeFlow(parseContent(file));
      const scripts = input.scriptId ? [flowScriptOf(content, input.scriptId)].filter(Boolean) : content.scripts;
      let script = null; let node = null;
      for (const candidate of scripts) {
        node = candidate.graph.nodes.find((item) => item.id === input.nodeId);
        if (node) { script = candidate; break; }
      }
      if (!node || !script) return errorResult('node not found');
      if (input.config && typeof input.config === 'object') {
        node.config = { ...node.config, ...input.config };
        // Setting a key to null removes it so defaults apply again.
        for (const [key, value] of Object.entries(input.config)) if (value === null) delete node.config[key];
      }
      if (Number.isFinite(Number(input.x))) node.x = Number(input.x);
      if (Number.isFinite(Number(input.y))) node.y = Number(input.y);
      await saveFlowProject(file, content, input.version, ctx);
      return textResult({ updated: true, node, scriptId: script.id, version: file.version });
    }

    if (name === 'flow_remove_node') {
      const file = await loadDoc(input.id, ctx.user);
      if (file.kind !== 'flow') return errorResult('not a Flow project');
      const content = normalizeFlow(parseContent(file));
      const scripts = input.scriptId ? [flowScriptOf(content, input.scriptId)].filter(Boolean) : content.scripts;
      let script = null;
      for (const candidate of scripts) {
        if (candidate.graph.nodes.some((item) => item.id === input.nodeId)) { script = candidate; break; }
      }
      if (!script) return errorResult('node not found');
      script.graph.nodes = script.graph.nodes.filter((item) => item.id !== input.nodeId);
      script.graph.edges = script.graph.edges.filter((edge) => edge.from.node !== input.nodeId && edge.to.node !== input.nodeId);
      await saveFlowProject(file, content, input.version, ctx);
      return textResult({ removed: input.nodeId, scriptId: script.id, version: file.version });
    }

    if (name === 'flow_connect') {
      const file = await loadDoc(input.id, ctx.user);
      if (file.kind !== 'flow') return errorResult('not a Flow project');
      const content = normalizeFlow(parseContent(file));
      const script = flowScriptOf(content, input.scriptId);
      if (!script) return errorResult('script not found');
      const fromNode = script.graph.nodes.find((item) => item.id === input.fromNode);
      const toNode = script.graph.nodes.find((item) => item.id === input.toNode);
      if (!fromNode || !toNode) return errorResult('node not found');
      const fromPin = flowPinOf(fromNode, input.fromPin);
      const toPin = flowPinOf(toNode, input.toPin);
      if (!fromPin || !toPin) return errorResult('pin not found');
      if (fromPin.kind !== toPin.kind) return errorResult('execution pins only connect to execution pins, and data pins only connect to data pins');
      const verdict = canConnect(fromPin.type, toPin.type);
      if (!verdict.ok) return errorResult(`${verdict.reason} ${verdict.suggestion || ''}`.trim());
      if (fromPin.kind !== 'exec') script.graph.edges = script.graph.edges.filter((edge) => !(edge.to.node === toNode.id && edge.to.pin === toPin.id));
      const duplicate = script.graph.edges.find((edge) => edge.from.node === fromNode.id && edge.from.pin === fromPin.id && edge.to.node === toNode.id && edge.to.pin === toPin.id);
      if (duplicate) return textResult({ connected: false, edge: duplicate, message: 'already connected' });
      const edge = { id: flowId('w'), from: { node: fromNode.id, pin: fromPin.id }, to: { node: toNode.id, pin: toPin.id }, kind: fromPin.kind === 'exec' ? 'exec' : 'data' };
      script.graph.edges.push(edge);
      await saveFlowProject(file, content, input.version, ctx);
      return textResult({ connected: true, edge, scriptId: script.id, version: file.version });
    }

    if (name === 'flow_disconnect') {
      const file = await loadDoc(input.id, ctx.user);
      if (file.kind !== 'flow') return errorResult('not a Flow project');
      const content = normalizeFlow(parseContent(file));
      const scripts = input.scriptId ? [flowScriptOf(content, input.scriptId)].filter(Boolean) : content.scripts;
      let found = false;
      for (const script of scripts) {
        const before = script.graph.edges.length;
        script.graph.edges = script.graph.edges.filter((edge) => edge.id !== input.edgeId);
        if (script.graph.edges.length !== before) { found = true; break; }
      }
      if (!found) return errorResult('edge not found');
      await saveFlowProject(file, content, input.version, ctx);
      return textResult({ removed: input.edgeId, version: file.version });
    }

    if (name === 'flow_create_function') {
      const file = await loadDoc(input.id, ctx.user);
      if (file.kind !== 'flow') return errorResult('not a Flow project');
      const content = normalizeFlow(parseContent(file));
      const fnName = String(input.name || '').trim();
      if (!/^[A-Za-z_$][\w$]{0,60}$/.test(fnName)) return errorResult('function names must start with a letter, _ or $');
      if (content.scripts.some((script) => script.type === 'function' && script.name === fnName)) return errorResult(`function “${fnName}” already exists`);
      const script = blankScript(flowId('s'), fnName, 'function');
      script.params = Array.isArray(input.params) ? input.params.map((param) => ({
        name: String(param.name || 'arg').replace(/[^A-Za-z0-9_]/g, '_'),
        type: String(param.type || 'any'),
        required: param.required !== false,
        description: String(param.description || ''),
      })) : [];
      script.returns = String(input.returns || 'any');
      content.scripts.push(script);
      await saveFlowProject(file, content, input.version, ctx);
      return textResult({ created: true, function: { id: script.id, name: script.name, params: script.params, returns: script.returns, entry: script.graph.nodes[0]?.id }, version: file.version });
    }

    if (name === 'studio_list_projects') {
      const rows = await FileRecord.findAll({
        where: { ownerId: ctx.user.id, kind: 'roblox' },
        order: [['updatedAt', 'DESC']],
        limit: clampLimit(input.limit),
        attributes: ['id', 'filename', 'version', 'updatedAt', 'createdAt'],
      });
      return textResult({ projects: rows.map((row) => ({ ...docMeta(row), studioUrl: `/studio/roblox/${row.id}` })) });
    }

    if (name === 'studio_get_scene') {
      const file = await loadDoc(input.id, ctx.user);
      if (file.kind !== 'roblox') return errorResult('not a Roblox project');
      const content = parseContent(file);
      return textResult({ project: docMeta(file), scene: content.scene || content, placeName: content.placeName || null });
    }

    if (name === 'studio_list_commands') {
      const file = await loadDoc(input.id, ctx.user);
      if (file.kind !== 'roblox') return errorResult('not a Roblox project');
      const commands = await StudioCommand.findAll({
        where: { fileId: file.id },
        order: [['createdAt', 'DESC']],
        limit: clampLimit(input.limit),
        attributes: ['id', 'kind', 'status', 'createdBy', 'error', 'createdAt', 'deliveredAt', 'appliedAt'],
      });
      return textResult({ commands });
    }

    if (name === 'studio_queue_command') {
      const file = await loadDoc(input.id, ctx.user);
      if (file.kind !== 'roblox') return errorResult('not a Roblox project');
      if (input.kind === 'delete' && !input.confirm) {
        return errorResult('delete requires confirm:true; call again with confirm when the deletion is intended');
      }
      let payload;
      try { payload = validateCommand(input.kind, input.payload); } catch (err) { return errorResult(err.message); }
      const preview = { kind: input.kind, payload, targetProject: file.filename };
      if (input.dry_run) return textResult({ dryRun: true, preview, queued: false });
      const command = await StudioCommand.create({
        id: nanoid(36),
        fileId: file.id,
        sessionId: null,
        kind: input.kind,
        payload,
        status: 'queued',
        createdBy: ctx.apiKey ? `mcp:${ctx.apiKey.id}` : `mcp:${ctx.user.id}`,
      });
      // Persist the previewed edit so it survives a reload before a plugin
      // connects; the next Studio snapshot remains authoritative.
      const current = parseContent(file);
      const before = JSON.stringify(current);
      const next = applyCommandToContent(current, command.kind, payload);
      const serialized = JSON.stringify(next);
      if (serialized !== before) {
        await file.update({ content: serialized, size: Buffer.byteLength(serialized), version: file.version + 1, updatedAt: new Date() });
      }
      return textResult({ queued: true, command: { id: command.id, kind: command.kind, status: command.status }, version: file.version, audit: 'The plugin is the final authority; watch studio_list_commands for apply/failure.' });
    }

    if (name === 'studio_create_snapshot') {
      const file = await loadDoc(input.id, ctx.user);
      if (file.kind !== 'roblox') return errorResult('not a Roblox project');
      const snap = await StudioSnapshot.create({ fileId: file.id, scene: file.content, label: String(input.label || 'MCP snapshot').slice(0, 160), createdBy: `mcp:${ctx.user.id}` });
      return textResult({ created: true, snapshotId: snap.id });
    }

    if (name === 'motion_list_projects') {
      const files = await FileRecord.findAll({
        where: { kind: 'video', ownerId: ctx.user.id },
        order: [['updatedAt', 'DESC']], limit: clampLimit(input.limit),
        attributes: ['id', 'filename', 'version', 'updatedAt', 'createdAt'],
      });
      return textResult({ projects: files.map((f) => ({ id: f.id, name: f.filename, version: Number(f.version) || 0, updatedAt: f.updatedAt, url: `/edit/${f.id}` })) });
    }

    if (name === 'motion_get_project') {
      const file = await loadMotionProject(String(input.id), ctx.user, 'viewer');
      if (!file) return errorResult('project not found');
      const assets = await MotionAsset.findAll({ where: { projectId: file.id } });
      const project = normalizeProject(parseContent(file));
      return textResult({
        project,
        assets: assets.map(assetJson),
        version: Number(file.version) || 0,
        role: file.accessRole,
        durationSeconds: timelineDuration(project) / TICKS,
      });
    }

    if (name === 'motion_create_project') {
      const width = Math.max(16, Math.min(7680, Number(input.width) || 1920));
      const height = Math.max(16, Math.min(4320, Number(input.height) || 1080));
      const fps = Math.max(1, Math.min(240, Number(input.fps) || 30));
      const project = newProject({ name: String(input.name).slice(0, 120), width, height, fps });
      const serialized = JSON.stringify(project);
      const file = await FileRecord.create({
        id: nanoid(12), slug: nanoid(10), filename: String(input.name).slice(0, 120),
        mime: 'application/vnd.cascade.motion+json', size: Buffer.byteLength(serialized),
        ownerId: ctx.user.id, ownerName: ctx.user.username, kind: 'video', content: serialized, version: 1,
      });
      await snapshot(file, ctx.user.id);
      recordEvent(ctx.req, 'create', { fileId: file.id });
      return textResult({ document: docMeta(file), tracks: project.tracks.map((t) => ({ id: t.id, name: t.name, type: t.type })) });
    }

    if (name === 'motion_apply_edits') {
      const file = await loadMotionProject(String(input.id), ctx.user, 'editor');
      if (!file) return errorResult('project not found');
      if (input.expectedVersion && Number(input.expectedVersion) !== Number(file.version)) {
        return errorResult(`version conflict: current version is ${file.version}`);
      }
      const base = normalizeProject(parseContent(file));
      let next;
      try { next = normalizeProject(applyEdits(base, input.ops)); } catch (err) { return errorResult(`invalid edit: ${err.message}`); }
      const assets = await MotionAsset.findAll({ where: { projectId: file.id }, attributes: ['id'] });
      const assetIds = new Set(assets.map((a) => a.id));
      const missing = next.clips.filter((c) => c.assetId && !assetIds.has(c.assetId));
      if (missing.length) return errorResult(`unknown assetId on clip(s): ${missing.map((c) => c.name).join(', ')}. Import media first.`);
      const summary = {
        clips: next.clips.length, tracks: next.tracks.length, effects: next.clips.reduce((n, c) => n + (c.effects?.length || 0), 0),
        durationSeconds: timelineDuration(next) / TICKS, changed: JSON.stringify(base) !== JSON.stringify(next),
      };
      if (input.dryRun) return textResult({ dryRun: true, summary, project: next });
      const serialized = serializedSize(next);
      const [affected] = await FileRecord.update({ content: serialized, size: Buffer.byteLength(serialized), version: sequelize.literal('version + 1'), updatedAt: new Date() }, { where: { id: file.id, version: file.version } });
      if (!affected) {
        const latest = await FileRecord.findByPk(file.id, { attributes: ['version'] });
        return errorResult(`version conflict: current version is ${latest?.version ?? 'unknown'}`);
      }
      await snapshot(file, ctx.user.id);
      recordEvent(ctx.req, 'edit', { fileId: file.id });
      await file.reload();
      return textResult({ saved: true, version: file.version, summary });
    }

    if (name === 'motion_list_media') {
      const file = await loadMotionProject(String(input.id), ctx.user, 'viewer');
      if (!file) return errorResult('project not found');
      const attached = await MotionAsset.findAll({ where: { projectId: file.id }, order: [['createdAt', 'ASC']] });
      const attachedFileIds = attached.map((a) => a.fileId);
      const library = await FileRecord.findAll({
        where: { ownerId: ctx.user.id, mime: { [Op.or]: [{ [Op.like]: 'video/%' }, { [Op.like]: 'audio/%' }, { [Op.like]: 'image/%' }] }, ...(attachedFileIds.length ? { id: { [Op.notIn]: attachedFileIds } } : {}) },
        attributes: ['id', 'filename', 'mime', 'size', 'createdAt'], order: [['createdAt', 'DESC']], limit: 100,
      });
      return textResult({ attached: attached.map(assetJson), library: library.map((f) => ({ fileId: f.id, name: f.filename, mime: f.mime, size: f.size })) });
    }

    if (name === 'motion_import_media') {
      const project = await loadMotionProject(String(input.id), ctx.user, 'editor');
      if (!project) return errorResult('project not found');
      const file = await FileRecord.findByPk(String(input.fileId));
      if (!file || (file.ownerId !== ctx.user.id && ctx.user.role !== 'admin')) return errorResult('file not found');
      if (!/^(video|audio|image)\//.test(file.mime || '')) return errorResult('only audio, video and image files can be imported');
      const existing = await MotionAsset.findOne({ where: { projectId: project.id, fileId: file.id } });
      if (existing) return textResult({ asset: assetJson(existing), duplicate: true });
      try {
        const owner = await ctx.user;
        const settings = await getSettings();
        const { asset, duplicate } = await ingestFile({ file, project, owner, settings: settings.motion });
        recordEvent(ctx.req, 'edit', { fileId: project.id });
        return textResult({ asset: assetJson(asset), duplicate });
      } catch (err) { return errorResult(err.message); }
    }

    if (name === 'motion_job_status') {
      const job = await MotionJob.findByPk(String(input.id));
      if (!job) return errorResult('job not found');
      const project = await loadMotionProject(job.projectId, ctx.user, 'viewer');
      if (!project) return errorResult('job not found');
      return textResult({ job: {
        id: job.id, type: job.type, status: job.status, progress: Math.round(Number(job.progress) || 0),
        stage: job.stage, error: job.error, warnings: job.result?.warnings || [],
        downloadUrl: job.outputFileId ? `/api/motion/jobs/${job.id}/download` : null,
        result: job.result ? { duration: job.result.duration, width: job.result.width, height: job.result.height, size: job.result.size } : null,
      } });
    }

    if (name === 'motion_history') {
      const file = await loadMotionProject(String(input.id), ctx.user, 'viewer');
      if (!file) return errorResult('project not found');
      const versions = await DocVersion.findAll({ where: { fileId: file.id }, order: [['version', 'DESC']], limit: clampLimit(input.limit), attributes: ['version', 'createdAt', 'createdBy'] });
      return textResult({ currentVersion: file.version, versions });
    }

    if (name === 'motion_undo') {
      const file = await loadMotionProject(String(input.id), ctx.user, 'editor');
      if (!file) return errorResult('project not found');
      if (input.expectedVersion && Number(input.expectedVersion) !== Number(file.version)) return errorResult(`version conflict: current version is ${file.version}`);
      const snap = await DocVersion.findOne({ where: { fileId: file.id, version: { [Op.lt]: file.version } }, order: [['version', 'DESC']] });
      if (!snap) return errorResult('no earlier version');
      const content = normalizeProject(JSON.parse(snap.content || '{}'));
      const serialized = JSON.stringify(content);
      const [affected] = await FileRecord.update({ content: serialized, size: Buffer.byteLength(serialized), version: sequelize.literal('version + 1'), updatedAt: new Date() }, { where: { id: file.id, version: file.version } });
      if (!affected) return errorResult('version conflict');
      await snapshot(file, ctx.user.id);
      await file.reload();
      return textResult({ restoredFrom: snap.version, version: file.version });
    }

    if (name === 'motion_render') {
      const file = await loadMotionProject(String(input.id), ctx.user, 'editor');
      if (!file) return errorResult('project not found');
      if (file.accessRole !== 'owner' && ctx.user.role !== 'admin') return errorResult('only the project owner can render');
      const project = normalizeProject(parseContent(file));
      if (timelineDuration(project) <= 0) return errorResult('the timeline is empty');
      const settings = await (await import('./db.js')).getSettings();
      const caps = await capabilities(settings.motion);
      if (!caps.available) return errorResult('FFmpeg is not available on the server');
      const job = await enqueueJob({ type: 'export', projectId: file.id, ownerId: ctx.user.id, params: { exportSettings: input.settings || {}, project, ownerName: ctx.user.username, projectName: project.name } });
      return textResult({ jobId: job.id, status: job.status, statusTool: 'motion_job_status' });
    }

    if (name === 'motion_capture_frame') {
      const file = await loadMotionProject(String(input.id), ctx.user, 'viewer');
      if (!file) return errorResult('project not found');
      const project = normalizeProject(parseContent(file));
      const time = Math.max(0, Math.min(Number(input.time) || 0, timelineDuration(project)));
      try {
        const png = await renderStill({ project, projectId: file.id, time, width: Math.min(1920, Number(input.width) || 960) });
        return {
          content: [
            { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
            { type: 'text', text: JSON.stringify({ time, timeSeconds: time / TICKS, width: project.width, height: project.height, version: file.version }) },
          ],
        };
      } catch (err) { return errorResult(err.message); }
    }

    if (name === 'music_list_projects') {
      const files = await FileRecord.findAll({
        where: { kind: 'music', ownerId: ctx.user.id },
        order: [['updatedAt', 'DESC']],
        limit: clampLimit(input.limit),
        attributes: ['id', 'filename', 'version', 'updatedAt', 'createdAt', 'isPublic'],
      });
      return textResult({
        projects: files.map((file) => ({
          id: file.id,
          name: file.filename,
          version: Number(file.version) || 0,
          isPublic: !!file.isPublic,
          updatedAt: file.updatedAt,
          url: `/edit/${file.id}`,
        })),
      });
    }

    if (name === 'music_get_project') {
      const file = await loadMusicProject(String(input.id), ctx.user);
      const project = normalizeMusicProject(parseContent(file));
      const clips = project.clips.length;
      return textResult({
        id: file.id,
        name: file.filename,
        version: Number(file.version) || 0,
        role: file.accessRole || 'owner',
        project,
        summary: {
          bpm: project.bpm,
          timeSignature: project.timeSignature,
          tracks: project.tracks.length,
          instruments: project.instruments.length,
          patterns: project.patterns.length,
          notes: project.patterns.reduce((sum, pattern) => sum + pattern.notes.length, 0),
          clips,
          effects: project.tracks.reduce((sum, track) => sum + (project.mixer.channels[track.id]?.effects.length || 0), 0),
          automation: project.automation.length,
          lengthBeats: musicEndBeat(project),
          lengthSeconds: Math.round((musicEndBeat(project) * 60 / project.bpm) * 1000) / 1000,
        },
        assets: project.assets.map(({ fileId, libraryId, name, duration, license }) => ({ fileId, libraryId, name, duration, license })),
      });
    }

    if (name === 'music_create_project') {
      const templateId = input.templateId ? String(input.templateId) : null;
      let content = templateId ? contentFor('music', templateId) : buildContent(null, 'music');
      if (!content) content = buildContent(null, 'music');
      const name = String(input.name || 'Untitled song').trim().slice(0, 120) || 'Untitled song';
      content.name = name;
      if (input.bpm !== undefined) content.bpm = Math.max(20, Math.min(999, Number(input.bpm) || 120));
      const normalized = normalizeMusicProject(content);
      const serialized = serializedSize(normalized);
      const file = await FileRecord.create({
        id: nanoid(12),
        slug: nanoid(10),
        filename: name,
        mime: 'application/x-cascade-music',
        size: Buffer.byteLength(serialized),
        ownerId: ctx.user.id,
        ownerName: ctx.user.username,
        isPublic: input.isPublic === true,
        replicas: [],
        content: serialized,
        kind: 'music',
        template: templateId ? String(templateId) : null,
        version: 1,
      });
      await snapshot(file, ctx.user.id);
      recordEvent(ctx.req, 'create', { fileId: file.id });
      return textResult({ document: docMeta(file), bpm: normalized.bpm, tracks: normalized.tracks.map((track) => ({ id: track.id, name: track.name })) });
    }

    if (name === 'music_apply_edits') {
      const file = await loadMusicProject(String(input.id), ctx.user);
      if (input.expectedVersion && Number(input.expectedVersion) !== Number(file.version)) {
        return errorResult(`version conflict: current version is ${file.version}`);
      }
      const base = normalizeMusicProject(parseContent(file));
      let result;
      try {
        result = applyMusicEdits(base, input.ops);
      } catch (err) {
        return errorResult(`invalid edit: ${err.message}`);
      }
      if (input.dryRun) return textResult({ dryRun: true, summary: result.summary, project: result.project });
      const saved = await saveMusicProject(file, result.project, input.expectedVersion, ctx);
      return textResult({ saved: true, version: saved.version, summary: result.summary });
    }

    if (name === 'music_generate') {
      const file = await loadMusicProject(String(input.id), ctx.user);
      if (input.expectedVersion && Number(input.expectedVersion) !== Number(file.version)) {
        return errorResult(`version conflict: current version is ${file.version}`);
      }
      const base = normalizeMusicProject(parseContent(file));
      let result;
      try {
        result = generateIntoProject(base, input);
      } catch (err) {
        return errorResult(`invalid generator: ${err.message}`);
      }
      if (input.dryRun) return textResult({ dryRun: true, summary: result.summary, project: result.project });
      const saved = await saveMusicProject(file, result.project, input.expectedVersion, ctx);
      return textResult({ saved: true, version: saved.version, summary: result.summary });
    }

    if (name === 'music_render') {
      const file = await loadMusicProject(String(input.id), ctx.user);
      if (file.accessRole !== 'owner' && ctx.user.role !== 'admin') return errorResult('only the project owner can render');
      const project = normalizeMusicProject(parseContent(file));
      if (!project.clips.length) return errorResult('the arrangement has no clips; add clips before rendering');
      const options = {
        format: input.format || 'wav',
        sampleRate: input.sampleRate || 48000,
        bitDepth: input.bitDepth || 16,
        bitrate: input.bitrate || 256,
        stems: !!input.stems,
        loopOnly: !!input.loopOnly,
        filename: file.filename,
      };
      const job = await enqueueMusicExport({
        projectId: file.id,
        ownerId: ctx.user.id,
        params: { options, projectName: file.filename },
      });
      recordEvent(ctx.req, 'edit', { fileId: file.id });
      return textResult({ jobId: job.id, status: job.status, statusTool: 'music_job_status', format: options.format });
    }

    if (name === 'music_job_status') {
      const job = await MotionJob.findOne({ where: { id: String(input.id), type: 'music-export', ownerId: ctx.user.id } });
      if (!job) return errorResult('job not found');
      return textResult({ job: jobJson(job) });
    }

    if (name === 'music_history') {
      const file = await loadMusicProject(String(input.id), ctx.user);
      const versions = await DocVersion.findAll({
        where: { fileId: file.id },
        order: [['version', 'DESC']],
        limit: clampLimit(input.limit),
        attributes: ['version', 'createdAt', 'createdBy'],
      });
      return textResult({ currentVersion: file.version, versions });
    }

    if (name === 'music_undo') {
      const file = await loadMusicProject(String(input.id), ctx.user);
      if (input.expectedVersion && Number(input.expectedVersion) !== Number(file.version)) {
        return errorResult(`version conflict: current version is ${file.version}`);
      }
      const previous = await DocVersion.findOne({
        where: { fileId: file.id, version: { [Op.lt]: file.version } },
        order: [['version', 'DESC']],
      });
      if (!previous) return errorResult('no earlier version');
      let content;
      try {
        content = normalizeMusicProject(JSON.parse(previous.content || '{}'));
      } catch {
        return errorResult('the previous version is not valid project JSON');
      }
      const saved = await saveMusicProject(file, content, null, ctx);
      return textResult({ restoredFrom: previous.version, version: saved.version });
    }

    if (name === 'music_import_midi') {
      const file = await loadMusicProject(String(input.id), ctx.user);
      if (input.expectedVersion && Number(input.expectedVersion) !== Number(file.version)) {
        return errorResult(`version conflict: current version is ${file.version}`);
      }
      const raw = String(input.midiBase64 || '').replace(/^data:audio\/midi;base64,/, '');
      const bytes = Buffer.from(raw, 'base64');
      if (!bytes.length || bytes.length > 8 * 1024 * 1024) return errorResult('MIDI data must be between 1 byte and 8 MB');
      const base = normalizeMusicProject(parseContent(file));
      let summary;
      try {
        parseMidi(bytes);
        summary = importMidiIntoProject(base, bytes);
      } catch (err) {
        return errorResult(`invalid MIDI file: ${err.message}`);
      }
      const next = normalizeMusicProject(base);
      if (input.dryRun) return textResult({ dryRun: true, bpm: next.bpm, tracks: summary.tracks, project: next });
      const saved = await saveMusicProject(file, next, input.expectedVersion, ctx);
      return textResult({ saved: true, version: saved.version, bpm: next.bpm, tracks: summary.tracks });
    }

    if (name === 'music_export_midi') {
      const file = await loadMusicProject(String(input.id), ctx.user);
      const project = normalizeMusicProject(parseContent(file));
      const bytes = exportMusicMidi(project);
      const stored = await createStoredFile({
        buffer: Buffer.from(bytes),
        filename: `${String(project.name || file.filename).replace(/[^\w.-]+/g, '-')}.mid`,
        mimeType: 'audio/midi',
        ownerId: ctx.user.id,
        ownerName: ctx.user.username,
        kind: 'file',
      });
      return textResult({
        fileId: stored.id,
        filename: stored.filename,
        size: stored.size,
        downloadUrl: `/download/${stored.id}`,
      });
    }

    if (name === 'music_to_motion' || name === 'music_to_game') {
      const file = await loadMusicProject(String(input.id), ctx.user);
      if (file.accessRole !== 'owner' && ctx.user.role !== 'admin') return errorResult('only the project owner can export');
      const project = normalizeMusicProject(parseContent(file));
      const rendered = await renderMusicProject(project, { sampleRate: 48000 });
      const { encodeWav } = await import('../public/music/dsp.mjs');
      const audioFile = await createStoredFile({
        buffer: Buffer.from(encodeWav(rendered.channels, rendered.sampleRate, 16)),
        filename: `${String(project.name || file.filename).replace(/[^\w.-]+/g, '-')}.wav`,
        mimeType: 'audio/wav',
        ownerId: ctx.user.id,
        ownerName: ctx.user.username,
        kind: 'file',
      });
      const result = name === 'music_to_motion'
        ? await musicToMotion({ audioFile, project, owner: ctx.user, seconds: rendered.seconds })
        : await musicToGame({ audioFile, project, owner: ctx.user, seconds: rendered.seconds });
      return textResult({ id: result.file.id, url: `/edit/${result.file.id}`, audioFileId: audioFile.id });
    }

    if (name === 'list_form_responses') {
      const file = await loadDoc(input.id, ctx.user);
      if (file.kind !== 'form') return errorResult('document is not a form');
      const form = parseContent(file);
      const fields = (form.fields || []).map(({ id, type, label, required, options, help }) => ({
        id, type, label, required: !!required, options: options || [], help: help || '',
      }));
      const attributes = ['id', 'data', 'createdAt'];
      if (input.responseId !== undefined) {
        const responseId = Number(input.responseId);
        if (!Number.isInteger(responseId) || responseId < 1) return errorResult('responseId must be a positive integer');
        const response = await FormResponse.findOne({
          where: { id: responseId, fileId: file.id },
          attributes,
        });
        if (!response) return errorResult('response not found');
        return textResult({ id: file.id, name: file.filename, fields, response });
      }
      const responses = await FormResponse.findAll({
        where: { fileId: file.id },
        order: [['id', 'DESC']],
        limit: clampLimit(input.limit),
        // Never expose the stored submitter IP through MCP.
        attributes,
      });
      return textResult({ id: file.id, name: file.filename, fields, responses });
    }

    return errorResult('tool not implemented');
  } catch (err) {
    if (err instanceof ToolError) return errorResult(err.message);
    console.error('[cascade-mcp] tool failure:', err?.message || 'unknown error');
    return errorResult('tool failed');
  }
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

async function handleMessage(message, ctx) {
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return jsonRpcError(message?.id, -32600, 'invalid JSON-RPC request');
  }

  const isNotification = message.id === undefined;
  const { method } = message;
  const params = message.params && typeof message.params === 'object' && !Array.isArray(message.params) ? message.params : {};

  if (isNotification) {
    // `notifications/initialized` and cancellation notifications have no response.
    return null;
  }

  try {
    if (method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION;
      return jsonRpcResult(message.id, {
        protocolVersion: SUPPORTED_VERSIONS.has(requested) ? requested : PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        },
        serverInfo: { name: 'cascade-workspace', version: '1.1.0' },
        instructions: 'Use your Cascade API key. Start with whoami, list_folders, list_templates, and list_documents. Read a document before update_document, pass its version, use restore_version for history, and pass confirm:true only when deletion is intended. For video, use motion_get_project before motion_apply_edits, then motion_render. For music, use music_get_project before music_apply_edits, music_generate for musical material, and music_render for a real audio file; music_undo restores the previous version. Every tool is owner-scoped; read-only keys cannot mutate.',
      });
    }

    if (method === 'ping') return jsonRpcResult(message.id, {});

    if (method === 'tools/list') {
      const visible = tools.filter((tool) => !ctx.apiKey || ctx.apiKey.scope !== 'read' || READ_TOOLS.has(tool.name));
      return jsonRpcResult(message.id, { tools: visible });
    }

    if (method === 'tools/call') {
      const name = String(params.name || '');
      if (!name) return jsonRpcError(message.id, -32602, 'tool name is required');
      const result = await callTool(name, params.arguments, ctx);
      return jsonRpcResult(message.id, result);
    }

    if (method === 'resources/list') {
      const files = await FileRecord.findAll({
        where: { ownerId: ctx.user.id, kind: { [Op.ne]: 'file' } },
        order: [['updatedAt', 'DESC']],
        limit: 50,
        attributes: ['id', 'filename', 'kind', 'version', 'updatedAt'],
      });
      return jsonRpcResult(message.id, {
        resources: files.map((file) => ({
          uri: `cascade://documents/${file.id}`,
          name: file.filename,
          description: `${file.kind} document, version ${file.version}`,
          mimeType: 'application/json',
        })),
      });
    }

    if (method === 'resources/read') {
      const uri = String(params.uri || '');
      const match = /^cascade:\/\/documents\/([A-Za-z0-9_-]+)$/.exec(uri);
      if (!match) return jsonRpcError(message.id, -32602, 'unsupported resource URI');
      const file = await loadDoc(match[1], ctx.user);
      const text = JSON.stringify({ ...docMeta(file), content: parseContent(file) }, null, 2);
      return jsonRpcResult(message.id, {
        contents: [{ uri, mimeType: 'application/json', text }],
      });
    }

    return jsonRpcError(message.id, -32601, 'method not found');
  } catch (err) {
    if (err instanceof ProtocolError) return jsonRpcError(message.id, err.code, err.message);
    // resources/read is a protocol operation, not a tool result. The official
    // SDK validates its result schema and rejects a tool-shaped error.
    if (method === 'resources/read' && err instanceof ToolError) {
      // Do not echo the URI or any record-derived detail here. A foreign id and
      // a missing id must produce the same bytes for the caller.
      return jsonRpcError(message.id, -32602, 'resource not found');
    }
    if (err instanceof ToolError) return jsonRpcResult(message.id, errorResult(err.message));
    console.error('[cascade-mcp] request failure:', err?.message || 'unknown error');
    return jsonRpcError(message.id, -32603, 'internal error');
  }
}

function requireMcpAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'login required' });
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
}

// MCP 2025-11-25, Transports > Streamable HTTP > Protocol Version Header:
// a client MUST send MCP-Protocol-Version after initialization; a server MUST
// reject an invalid/unsupported value with 400. If it is absent, the revision
// says to assume 2025-03-26, which this handler also supports.
function requireMcpProtocolVersion(req, res, next) {
  const requested = req.get('mcp-protocol-version');
  if (requested && !SUPPORTED_VERSIONS.has(requested)) {
    return res.status(400).json(jsonRpcError(null, -32600, 'unsupported MCP-Protocol-Version'));
  }
  next();
}

// MCP 2025-11-25, Transports > Streamable HTTP > Security Warning:
// validate Origin on all connections. No header is normal for server-side MCP
// clients; a present but foreign Origin is rejected even for API-key requests.
function requireMcpOrigin(req, res, next) {
  const origin = req.get('origin');
  if (!origin) return next();
  let same = false;
  try {
    const parsed = new URL(origin);
    const expectedHost = req.get('x-forwarded-host') || req.get('host');
    const expectedProto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
    same = parsed.host === expectedHost && parsed.protocol === `${expectedProto}:`;
  } catch {
    same = false;
  }
  if (!same) return res.status(403).json(jsonRpcError(null, -32000, 'cross-origin request rejected'));
  next();
}

/*
 MCP 2025-11-25, Transports > Streamable HTTP design rationale:
 - Session Management, item 1: a server MAY assign Mcp-Session-Id. This server
   intentionally does not; every request carries its own API-key/session auth.
 - Listening for Messages from the Server, item 3: a server MUST either return
   an SSE stream for GET or return 405. We return 405, so no GET stream exists.
 - Session Management, item 5: DELETE may return 405 when explicit termination
   is not supported. We do that because there is no session to terminate.
 - Sending Messages to the Server, item 5: JSON responses are an allowed
   alternative to SSE for a POST request, and the official SDK accepts them.
*/
export function createMcpRouter() {
  const router = express.Router();

  router.use(requireMcpOrigin);
  router.use(requireMcpProtocolVersion);

  router.get('/', requireMcpAuth, (req, res) => {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'MCP uses Streamable HTTP POST requests' });
  });

  router.post('/', requireMcpAuth, wrap(async (req, res) => {
    const body = req.body;
    if (body === undefined || body === null) {
      return res.status(400).json(jsonRpcError(null, -32700, 'parse error'));
    }
    const ctx = { user: req.user, apiKey: req.apiKey, req };
    const messages = Array.isArray(body) ? body : [body];
    try {
      const responses = [];
      for (const message of messages) {
        const response = await handleMessage(message, ctx);
        if (response) responses.push(response);
      }
      if (!responses.length) return res.status(202).end();
      return res.status(200).json(Array.isArray(body) ? responses : responses[0]);
    } catch (err) {
      console.error('[cascade-mcp] transport failure:', err?.message || 'unknown error');
      return res.status(500).json(jsonRpcError(null, -32603, 'internal error'));
    }
  }));

  router.delete('/', requireMcpAuth, (req, res) => {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'MCP is stateless; there is no session to delete' });
  });

  return router;
}
