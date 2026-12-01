/* Cascade Music Studio — HTTP API.
 *
 * Mounted at /api/music. Project JSON is normal workspace content (Yjs +
 * autosave), so this router only covers audio ingest, the CC0 library,
 * offline rendering, jobs, MIDI files and cross-app export. */

import express from 'express';
import fs from 'node:fs';
import { nanoid } from 'nanoid';
import multer from 'multer';
import JSZip from 'jszip';
import { FileRecord, MotionJob, DocVersion, getSettings } from '../db.js';
import { requireLogin } from '../auth.js';
import { loadAccessibleFile, roleAtLeast } from '../access.js';
import { readFileWithFallback, localPath } from '../storage.js';
import { createStoredFile } from '../motion/assets.js';
import { recordEvent } from '../analytics.js';
import { ensureLibrary, libraryItem } from './library.js';
import { exportMidi, importMidiIntoProject, parseMidi } from '../../public/music/midi.mjs';
import { normalizeProject } from '../../public/music/schema.mjs';
import {
  MUSIC_FORMATS, enqueueMusicExport, exportMusicProject, jobJson, musicToGame, musicToMotion,
  renderMusicProject, resolveMusicSettings, transcodeAudioBytes,
} from './render.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 64 * 1024 * 1024, files: 1 } });
const renderUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 96 * 1024 * 1024, files: 32 } });
const MAX_EXPORT_BYTES = 96 * 1024 * 1024;

function safeName(value) {
  return String(value || 'music').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[^\w\-. ]+/g, '_').slice(0, 100) || 'music';
}

export function createMusicRouter() {
  const r = express.Router();
  r.use(express.json({ limit: '2mb' }));

  async function projectFor(req, res, minimum = 'viewer') {
    const { file, role } = await loadAccessibleFile(req.params.id, req.user, minimum);
    if (!file || file.kind !== 'music' || !role || !roleAtLeast(role, minimum)) {
      res.status(404).json({ error: 'project not found' });
      return null;
    }
    file.accessRole = role;
    return file;
  }

  function parseProject(file) {
    try {
      return normalizeProject(JSON.parse(file.content || '{}'));
    } catch {
      return normalizeProject({});
    }
  }

  r.get('/config', requireLogin, wrap(async (req, res) => {
    const settings = await getSettings();
    const { capabilities } = await import('../motion/ffmpeg.js');
    const caps = await capabilities(settings.motion);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      ok: true,
      ffmpeg: { available: caps.available, version: caps.version },
      formats: MUSIC_FORMATS,
      sampleRates: [44100, 48000, 88200, 96000],
      bitDepths: [16, 24, 32],
      bitrates: [128, 192, 256, 320],
      maxExportBytes: MAX_EXPORT_BYTES,
      maxRenderSeconds: 15 * 60,
      library: {
        license: 'CC0-1.0',
        attribution: 'Cascade Music Studio (original generated samples)',
        count: ensureLibrary().length,
      },
    });
  }));

  r.get('/library', wrap(async (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json({
      ok: true,
      license: 'CC0-1.0',
      attribution: 'Cascade Music Studio (original generated samples)',
      items: ensureLibrary().map(({ file, ...rest }) => rest),
    });
  }));

  r.get('/library/:id', wrap(async (req, res) => {
    const item = libraryItem(req.params.id);
    if (!item) return res.status(404).send('not found');
    const stat = fs.statSync(item.file);
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) return res.status(416).set('Content-Range', `bytes */${stat.size}`).end();
      const start = match[1] === '' ? 0 : Number(match[1]);
      const end = match[2] === '' ? stat.size - 1 : Math.min(Number(match[2]), stat.size - 1);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
        return res.status(416).set('Content-Range', `bytes */${stat.size}`).end();
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
      res.setHeader('Content-Length', String(end - start + 1));
      return fs.createReadStream(item.file, { start, end }).pipe(res);
    }
    res.setHeader('Content-Length', String(stat.size));
    return fs.createReadStream(item.file).pipe(res);
  }));

  r.post('/upload', requireLogin, upload.single('file'), wrap(async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'file is required' });
    const mimeType = String(req.file.mimetype || '');
    const original = String(req.file.originalname || 'sample.wav').slice(0, 200);
    const ext = original.split('.').pop().toLowerCase();
    const audioMimes = new Set([
      'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/aac',
      'audio/flac', 'audio/x-flac', 'audio/ogg', 'audio/opus', 'audio/webm', 'audio/aiff', 'audio/x-aiff',
      'audio/x-m4a', 'audio/vnd.wave', 'application/ogg',
    ]);
    const allowed = ['wav', 'mp3', 'ogg', 'oga', 'flac', 'aac', 'm4a', 'aif', 'aiff', 'opus', 'webm', 'mp4'];
    if (!audioMimes.has(mimeType) && !allowed.includes(ext)) {
      return res.status(415).json({ error: 'only audio files can be imported into Music Studio' });
    }
    const file = await createStoredFile({
      buffer: req.file.buffer,
      filename: original,
      mimeType: mimeType || 'audio/wav',
      ownerId: req.user.id,
      ownerName: req.user.username,
      kind: 'file',
    });
    let duration = 0;
    let sampleRate = 0;
    let channels = 0;
    try {
      const settings = await getSettings();
      const { probeFile } = await import('../motion/ffmpeg.js');
      const probe = await probeFile(localPath(file.id), settings.motion);
      duration = Number(probe.duration) || 0;
      sampleRate = Number(probe.audioSampleRate) || 0;
      channels = Number(probe.audioChannels) || 0;
    } catch {
      /* the browser decodes it even if FFprobe is unavailable */
    }
    recordEvent(req, 'upload', { fileId: file.id });
    res.json({
      ok: true,
      file: {
        id: file.id,
        filename: file.filename,
        mime: file.mime,
        size: file.size,
        url: `/f/${file.id}/raw`,
        duration,
        sampleRate,
        channels,
      },
    });
  }));

  r.get('/projects/:id/audio/:assetId', requireLogin, wrap(async (req, res) => {
    const project = await projectFor(req, res, 'viewer');
    if (!project) return;
    const content = parseProject(project);
    const asset = (content.assets || []).find((item) => item.id === req.params.assetId);
    if (!asset) return res.status(404).send('not found');
    if (asset.libraryId) {
      const item = libraryItem(asset.libraryId);
      if (!item) return res.status(404).send('not found');
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'private, max-age=86400');
      return fs.createReadStream(item.file).pipe(res);
    }
    if (!asset.fileId) return res.status(404).send('not found');
    const file = await FileRecord.findByPk(asset.fileId);
    if (!file) return res.status(404).send('not found');
    res.setHeader('Content-Type', file.mime || 'audio/wav');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    const local = localPath(file.id);
    if (local && fs.existsSync(local)) return fs.createReadStream(local).pipe(res);
    const { buffer } = await readFileWithFallback(file);
    return res.send(buffer);
  }));

  /* Browser offline render → server transcode/store. The editor sends one WAV
   * for a master mix, or several named WAVs for stems. */
  r.post('/projects/:id/audio', requireLogin, renderUpload.array('wav', 32), wrap(async (req, res) => {
    const project = await projectFor(req, res, 'editor');
    if (!project) return;
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'wav is required' });
    let total = 0;
    for (const file of files) {
      total += file.size;
      const header = file.buffer.subarray(0, 12).toString('latin1');
      if (!header.startsWith('RIFF') || header.slice(8, 12) !== 'WAVE') {
        return res.status(400).json({ error: 'exports must be uploaded as WAV before transcoding' });
      }
    }
    if (total > MAX_EXPORT_BYTES) return res.status(413).json({ error: 'render is too large' });
    const options = resolveMusicSettings({}, {
      format: req.body.format,
      sampleRate: req.body.sampleRate,
      bitDepth: req.body.bitDepth,
      bitrate: req.body.bitrate,
      filename: req.body.filename || pathSafe(req.body.name) || project.filename,
    });
    const format = MUSIC_FORMATS.find((item) => item.id === options.format) || MUSIC_FORMATS[0];
    try {
      if (files.length > 1 || req.body.stems === '1') {
        const labels = (() => {
          try { return JSON.parse(req.body.labels || '[]'); } catch { return []; }
        })();
        const zip = new JSZip();
        const folder = zip.folder(safeName(options.filename));
        files.forEach((file, index) => {
          const label = safeName(labels[index] || file.originalname || `stem-${index + 1}`);
          folder.file(`${label}.wav`, file.buffer);
        });
        const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 5 } });
        const stored = await createStoredFile({
          buffer,
          filename: `${safeName(options.filename)}-stems.zip`,
          mimeType: 'application/zip',
          ownerId: req.user.id,
          ownerName: req.user.username,
          kind: 'file',
        });
        recordEvent(req, 'edit', { fileId: project.id });
        return res.json({
          ok: true,
          export: {
            fileId: stored.id,
            filename: stored.filename,
            mime: stored.mime,
            size: stored.size,
            format: 'zip',
            downloadUrl: `/download/${stored.id}`,
            fileUrl: `/f/${stored.id}`,
          },
        });
      }
      const out = await transcodeAudioBytes(files[0].buffer, { ...options, filename: options.filename });
      const stored = await createStoredFile({
        buffer: out.buffer,
        filename: out.filename,
        mimeType: out.mime,
        ownerId: req.user.id,
        ownerName: req.user.username,
        kind: 'file',
      });
      recordEvent(req, 'edit', { fileId: project.id });
      res.json({
        ok: true,
        export: {
          fileId: stored.id,
          filename: stored.filename,
          mime: stored.mime,
          size: stored.size,
          format: format.id,
          sampleRate: options.sampleRate,
          bitDepth: options.bitDepth,
          downloadUrl: `/download/${stored.id}`,
          fileUrl: `/f/${stored.id}`,
        },
      });
    } catch (err) {
      res.status(400).json({ error: err.message || 'could not encode the export' });
    }
  }));

  /* Server-side offline render (MCP and the editor's "render on server"). */
  r.post('/projects/:id/render', requireLogin, wrap(async (req, res) => {
    const project = await projectFor(req, res, 'editor');
    if (!project) return;
    if (project.accessRole !== 'owner' && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'only the project owner can render' });
    }
    const options = resolveMusicSettings({}, req.body || {});
    const job = await enqueueMusicExport({
      projectId: project.id,
      ownerId: req.user.id,
      params: { options: { ...options, filename: project.filename } },
    });
    recordEvent(req, 'edit', { fileId: project.id });
    res.status(202).json({ ok: true, job: jobJson(job) });
  }));

  r.get('/jobs/:id', requireLogin, wrap(async (req, res) => {
    const job = await MotionJob.findOne({ where: { id: req.params.id, type: 'music-export', ownerId: req.user.id } });
    if (!job) return res.status(404).json({ error: 'job not found' });
    res.json({ ok: true, job: jobJson(job) });
  }));

  r.get('/jobs/:id/download', requireLogin, wrap(async (req, res) => {
    const job = await MotionJob.findOne({ where: { id: req.params.id, type: 'music-export' } });
    if (!job) return res.status(404).send('not found');
    if (job.ownerId !== req.user.id && req.user.role !== 'admin') return res.status(404).send('not found');
    if (!job.outputFileId) return res.status(404).send('not ready');
    const file = await FileRecord.findByPk(job.outputFileId);
    if (!file) return res.status(404).send('not found');
    const local = localPath(file.id);
    res.setHeader('Content-Type', file.mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.filename)}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    if (local && fs.existsSync(local)) return fs.createReadStream(local).pipe(res);
    const { buffer } = await readFileWithFallback(file);
    return res.send(buffer);
  }));

  /* MIDI ------------------------------------------------------------------ */
  r.get('/projects/:id/midi', requireLogin, wrap(async (req, res) => {
    const project = await projectFor(req, res, 'viewer');
    if (!project) return;
    const bytes = exportMidi(parseProject(project));
    res.setHeader('Content-Type', 'audio/midi');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(safeName(project.filename))}.mid"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(Buffer.from(bytes));
  }));

  r.post('/projects/:id/midi', requireLogin, upload.single('file'), wrap(async (req, res) => {
    const project = await projectFor(req, res, 'editor');
    if (!project) return;
    if (!req.file) return res.status(400).json({ error: 'MIDI file is required' });
    const content = parseProject(project);
    let summary;
    try {
      parseMidi(req.file.buffer);
      summary = importMidiIntoProject(content, req.file.buffer);
    } catch (err) {
      return res.status(400).json({ error: err.message || 'could not read the MIDI file' });
    }
    const next = normalizeProject(content);
    const serialized = JSON.stringify(next);
    const version = (Number(project.version) || 0) + 1;
    await DocVersion.create({ fileId: project.id, version: project.version, content: project.content || '{}', createdBy: req.user.id });
    await project.update({ content: serialized, size: Buffer.byteLength(serialized), version, updatedAt: new Date() });
    recordEvent(req, 'edit', { fileId: project.id });
    res.json({ ok: true, version, bpm: next.bpm, tracks: summary.tracks, content: next });
  }));

  /* Cross-app ------------------------------------------------------------- */
  r.post('/projects/:id/to-motion', requireLogin, wrap(async (req, res) => {
    const project = await projectFor(req, res, 'editor');
    if (!project) return;
    const content = parseProject(project);
    const rendered = await renderMusicProject(content, { sampleRate: 48000 });
    const wav = Buffer.from(await encodeWavSafe(rendered.channels, rendered.sampleRate));
    const audioFile = await createStoredFile({
      buffer: wav,
      filename: `${safeName(content.name)}.wav`,
      mimeType: 'audio/wav',
      ownerId: req.user.id,
      ownerName: req.user.username,
      kind: 'file',
    });
    const result = await musicToMotion({ audioFile, project: content, owner: req.user, seconds: rendered.seconds });
    res.json({ ok: true, id: result.file.id, url: `/edit/${result.file.id}`, audioFileId: audioFile.id });
  }));

  r.post('/projects/:id/to-game', requireLogin, wrap(async (req, res) => {
    const project = await projectFor(req, res, 'editor');
    if (!project) return;
    const content = parseProject(project);
    const rendered = await renderMusicProject(content, { sampleRate: 48000 });
    const wav = Buffer.from(await encodeWavSafe(rendered.channels, rendered.sampleRate));
    const audioFile = await createStoredFile({
      buffer: wav,
      filename: `${safeName(content.name)}.wav`,
      mimeType: 'audio/wav',
      ownerId: req.user.id,
      ownerName: req.user.username,
      kind: 'file',
    });
    const result = await musicToGame({ audioFile, project: content, owner: req.user, seconds: rendered.seconds });
    res.json({ ok: true, id: result.file.id, url: `/edit/${result.file.id}`, audioFileId: audioFile.id });
  }));

  return r;
}

function pathSafe(value) {
  return value ? safeName(value) : '';
}

async function encodeWavSafe(channels, sampleRate) {
  const { encodeWav } = await import('../../public/music/dsp.mjs');
  return encodeWav(channels, sampleRate, 16);
}
