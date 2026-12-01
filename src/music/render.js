/* Cascade Music Studio — server-side rendering.
 *
 * The Node renderer evaluates the same project with web-audio-engine's
 * OfflineAudioContext and the same engine module the browser uses. Filters,
 * oscillators, delays, waveshapers, buffer sources and panners are all
 * implemented by that package; convolver and DynamicsCompressor are not, which
 * is why the engine builds reverb from delays and dynamics from transfer
 * curves instead of relying on those nodes.
 *
 * Renders are written to Cascade Files, optionally transcoded with FFmpeg and
 * optionally split into per-track stems. */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { nanoid } from 'nanoid';
import JSZip from 'jszip';
import { Op } from 'sequelize';
import {
  FileRecord, MotionAsset, MotionJob, User, getSettings,
} from '../db.js';
import { readFileWithFallback } from '../storage.js';
import { createStoredFile } from '../motion/assets.js';
import { capabilities, binary, tmpFile, cleanupFile } from '../motion/ffmpeg.js';
import { secondsPerBeat, projectEndBeat, normalizeProject, trackById } from '../../public/music/schema.mjs';
import { createGraph, scheduleProject } from '../../public/music/engine.mjs';
import { encodeWav, decodeWav, rmsOf, peakOf } from '../../public/music/dsp.mjs';
import { libraryBuffer, libraryItem } from './library.js';

export const MUSIC_FORMATS = [
  { id: 'wav', label: 'WAV', ext: 'wav', mime: 'audio/wav', lossless: true },
  { id: 'mp3', label: 'MP3', ext: 'mp3', mime: 'audio/mpeg', lossless: false },
  { id: 'flac', label: 'FLAC', ext: 'flac', mime: 'audio/flac', lossless: true },
  { id: 'aac', label: 'AAC (M4A)', ext: 'm4a', mime: 'audio/mp4', lossless: false },
  { id: 'ogg', label: 'OGG Vorbis', ext: 'ogg', mime: 'audio/ogg', lossless: false },
];
export const MUSIC_FORMAT_BY_ID = new Map(MUSIC_FORMATS.map((format) => [format.id, format]));
export const MAX_RENDER_SECONDS = 15 * 60;

export function resolveMusicSettings(settings = {}, options = {}) {
  const format = MUSIC_FORMAT_BY_ID.get(String(options.format || 'wav')) || MUSIC_FORMAT_BY_ID.get('wav');
  const sampleRate = [44100, 48000, 88200, 96000].includes(Number(options.sampleRate)) ? Number(options.sampleRate) : 48000;
  const bitDepth = [16, 24, 32].includes(Number(options.bitDepth)) ? Number(options.bitDepth) : 16;
  const bitrate = [128, 192, 256, 320].includes(Number(options.bitrate)) ? Number(options.bitrate) : 256;
  return {
    format: format.id,
    container: format.id === 'aac' ? 'm4a' : format.ext,
    sampleRate,
    bitDepth,
    bitrate,
    stems: !!options.stems,
    loopOnly: !!options.loopOnly,
    filename: String(options.filename || '').slice(0, 120),
  };
}

function runFfmpeg(args, timeoutMs = 10 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const child = spawn(args[0], args.slice(1), { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, timeoutMs);
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-32000); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.trim().split('\n').slice(-3).join(' ') || `FFmpeg exited ${code}`));
    });
  });
}

async function ffmpegPath() {
  const settings = await getSettings();
  return binary(settings.motion, 'ffmpeg');
}

// WAV is the interchange format with FFmpeg. Non-WAV uploads are probed and
// converted to PCM first because web-audio-engine only decodes WAV.
async function bytesToWav(bytes, filename = 'sample') {
  const view = new DataView(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 12));
  const riff = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  const wave = bytes.byteLength >= 12 ? String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11)) : '';
  if (riff === 'RIFF' && wave === 'WAVE') return bytes;
  const input = tmpFile(path.extname(filename).replace(/^\./, '') || 'bin');
  const output = tmpFile('wav');
  fs.writeFileSync(input, bytes);
  try {
    const ffmpeg = await ffmpegPath();
    await runFfmpeg([ffmpeg, '-y', '-nostdin', '-i', input, '-vn', '-c:a', 'pcm_s16le', '-ar', '48000', output]);
    return fs.readFileSync(output);
  } finally {
    cleanupFile(input);
    cleanupFile(output);
  }
}

function toAudioBuffer(ctx, wavBytes) {
  const decoded = decodeWav(wavBytes.buffer.slice(wavBytes.byteOffset, wavBytes.byteOffset + wavBytes.byteLength));
  const buffer = ctx.createBuffer(decoded.channels.length, decoded.channels[0].length, decoded.sampleRate);
  decoded.channels.forEach((data, index) => buffer.getChannelData(index).set(data));
  return buffer;
}

async function loadAssets(ctx, project) {
  const assets = new Map();
  for (const asset of project.assets) {
    try {
      if (asset.libraryId) {
        const sample = libraryBuffer(asset.libraryId);
        if (!sample) continue;
        const buffer = ctx.createBuffer(sample.channels.length, sample.channels[0].length, sample.sampleRate);
        sample.channels.forEach((data, index) => buffer.getChannelData(index).set(data));
        assets.set(asset.id, buffer);
        continue;
      }
      if (!asset.fileId) continue;
      const file = await FileRecord.findByPk(asset.fileId);
      if (!file) continue;
      const { buffer: bytes } = await readFileWithFallback(file);
      const wav = await bytesToWav(bytes, file.filename);
      assets.set(asset.id, toAudioBuffer(ctx, wav));
    } catch (err) {
      console.warn(`[music] could not load asset ${asset.id}: ${err.message}`);
    }
  }
  return assets;
}

export async function renderMusicProject(project, options = {}) {
  let OfflineAudioContext;
  try {
    const module = await import('web-audio-engine');
    OfflineAudioContext = module.OfflineAudioContext || module.default?.OfflineAudioContext;
  } catch {
    throw new Error('The server audio renderer (web-audio-engine) is not installed');
  }
  if (!OfflineAudioContext) throw new Error('The server audio renderer is unavailable');

  const normalized = normalizeProject(project);
  const sampleRate = options.sampleRate || 48000;
  const spb = secondsPerBeat(normalized);
  let fromBeat = Math.max(0, Number(options.fromBeat) || 0);
  let toBeat = options.toBeat || projectEndBeat(normalized);
  if (options.loopOnly && normalized.loop?.end > normalized.loop?.start) {
    fromBeat = normalized.loop.start;
    toBeat = normalized.loop.end;
  }
  const seconds = Math.max(0.25, (toBeat - fromBeat) * spb + (options.tail ?? 2.5));
  const duration = Math.min(MAX_RENDER_SECONDS, seconds);
  const frames = Math.max(1, Math.ceil(duration * sampleRate));
  const ctx = new OfflineAudioContext(2, frames, sampleRate);
  const assets = await loadAssets(ctx, normalized);
  const graph = createGraph(ctx, normalized, { assets, soloTrackId: options.soloTrackId || null });
  scheduleProject(ctx, normalized, graph, {
    fromBeat,
    toBeat,
    timeAtBeat: (beat) => (beat - fromBeat) * spb,
  });
  const rendered = await ctx.startRendering();
  graph.cleanup();
  const channels = [rendered.getChannelData(0), rendered.getChannelData(1)];
  return {
    channels,
    sampleRate,
    seconds: rendered.duration,
    fromBeat,
    toBeat,
    rms: rmsOf(channels),
    peak: peakOf(channels),
  };
}

export async function transcodeMusic(channels, sampleRate, options, projectName = 'music') {
  const settings = resolveMusicSettings({}, options);
  const wav = Buffer.from(encodeWav(channels, sampleRate, settings.bitDepth));
  const format = MUSIC_FORMAT_BY_ID.get(settings.format);
  if (settings.format === 'wav') {
    return { buffer: wav, filename: `${safeName(settings.filename || projectName)}.wav`, mime: format.mime };
  }
  const input = tmpFile('wav');
  const output = tmpFile(format.ext);
  fs.writeFileSync(input, wav);
  try {
    const ffmpeg = await ffmpegPath();
    const args = [ffmpeg, '-y', '-nostdin', '-i', input, '-vn'];
    if (settings.format === 'mp3') args.push('-c:a', 'libmp3lame', '-b:a', `${settings.bitrate}k`);
    else if (settings.format === 'flac') args.push('-c:a', 'flac', '-sample_fmt', settings.bitDepth === 32 ? 's32' : 's16');
    else if (settings.format === 'aac') args.push('-c:a', 'aac', '-b:a', `${settings.bitrate}k`, '-movflags', '+faststart');
    else if (settings.format === 'ogg') args.push('-c:a', 'libvorbis', '-q:a', '6');
    else throw new Error(`Unsupported format: ${settings.format}`);
    args.push(output);
    await runFfmpeg(args);
    return { buffer: fs.readFileSync(output), filename: `${safeName(settings.filename || projectName)}.${format.ext}`, mime: format.mime };
  } finally {
    cleanupFile(input);
    cleanupFile(output);
  }
}

/** Transcode an already-rendered WAV (browser export) with FFmpeg. */
export async function transcodeAudioBytes(wavBuffer, options = {}) {
  const settings = resolveMusicSettings({}, options);
  if (settings.format === 'wav') return { buffer: wavBuffer, filename: `${safeName(settings.filename)}.wav`, mime: 'audio/wav' };
  const format = MUSIC_FORMAT_BY_ID.get(settings.format);
  const input = tmpFile('wav');
  const output = tmpFile(format.ext);
  fs.writeFileSync(input, wavBuffer);
  try {
    const ffmpeg = await ffmpegPath();
    const args = [ffmpeg, '-y', '-nostdin', '-i', input, '-vn'];
    if (settings.format === 'mp3') args.push('-c:a', 'libmp3lame', '-b:a', `${settings.bitrate}k`);
    else if (settings.format === 'flac') args.push('-c:a', 'flac', '-sample_fmt', settings.bitDepth === 32 ? 's32' : 's16');
    else if (settings.format === 'aac') args.push('-c:a', 'aac', '-b:a', `${settings.bitrate}k`, '-movflags', '+faststart');
    else if (settings.format === 'ogg') args.push('-c:a', 'libvorbis', '-q:a', '6');
    else throw new Error(`Unsupported format: ${settings.format}`);
    args.push(output);
    await runFfmpeg(args);
    return { buffer: fs.readFileSync(output), filename: `${safeName(settings.filename)}.${format.ext}`, mime: format.mime };
  } finally {
    cleanupFile(input);
    cleanupFile(output);
  }
}

function safeName(value) {
  return String(value || 'music').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[^\w\-. ]+/g, '_').slice(0, 100) || 'music';
}

/** Render, transcode and save a project (or stems) into Cascade Files. */
export async function exportMusicProject({ project, owner, options = {}, purpose = 'music', projectName = null }) {
  const name = projectName || project.name || 'Song';
  const settings = resolveMusicSettings({}, options);
  const caps = await capabilities((await getSettings()).motion);
  if (!caps.available && settings.format !== 'wav') {
    throw new Error('FFmpeg is not available, so only WAV export is possible');
  }
  if (settings.stems) {
    const zip = new JSZip();
    const folder = zip.folder(safeName(name));
    const stems = [];
    for (const track of project.tracks) {
      const instrument = project.instruments.find((ins) => ins.id === track.instrumentId);
      const label = safeName(`${String(project.tracks.indexOf(track) + 1).padStart(2, '0')} ${track.name}`);
      const stem = await renderMusicProject(project, { ...settings, soloTrackId: track.id, loopOnly: settings.loopOnly });
      if (settings.format === 'wav') {
        folder.file(`${label}.wav`, Buffer.from(encodeWav(stem.channels, stem.sampleRate, settings.bitDepth)));
      } else {
        const out = await transcodeMusic(stem.channels, stem.sampleRate, { ...settings, filename: label });
        folder.file(out.filename, out.buffer);
      }
      stems.push({ track: track.name, instrument: instrument?.name || track.type, seconds: Math.round(stem.seconds * 1000) / 1000 });
    }
    const zipBuffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 5 } });
    const file = await createStoredFile({
      buffer: zipBuffer,
      filename: `${safeName(name)}-stems.zip`,
      mimeType: 'application/zip',
      ownerId: owner.id,
      ownerName: owner.username,
      kind: 'file',
    });
    return {
      file,
      filename: file.filename,
      mime: 'application/zip',
      format: 'zip',
      stems,
      rms: null,
      peak: null,
      seconds: null,
    };
  }
  const rendered = await renderMusicProject(project, { ...settings, loopOnly: settings.loopOnly });
  const out = await transcodeMusic(rendered.channels, rendered.sampleRate, { ...settings, filename: name });
  const file = await createStoredFile({
    buffer: out.buffer,
    filename: out.filename,
    mimeType: out.mime,
    ownerId: owner.id,
    ownerName: owner.username,
    kind: 'file',
  });
  return {
    file,
    filename: out.filename,
    mime: out.mime,
    format: settings.format,
    seconds: Math.round(rendered.seconds * 1000) / 1000,
    sampleRate: rendered.sampleRate,
    bitDepth: settings.bitDepth,
    rms: Math.round(rendered.rms * 10000) / 10000,
    peak: Math.round(rendered.peak * 10000) / 10000,
    purpose,
  };
}

/* ------------------------------------------------------------------------- */
/* Jobs                                                                      */
/* ------------------------------------------------------------------------- */

const queue = [];
let running = false;
let resetDone = false;

export async function resetMusicJobs() {
  if (resetDone) return;
  resetDone = true;
  try {
    await MotionJob.update({
      status: 'failed',
      error: 'The server restarted before this render finished. Start it again.',
      stage: 'interrupted',
      finishedAt: new Date(),
    }, { where: { type: 'music-export', status: { [Op.in]: ['queued', 'running'] } } });
  } catch { /* the table may be empty */ }
}

export async function enqueueMusicExport({ projectId, ownerId, params }) {
  const job = await MotionJob.create({
    id: nanoid(20),
    projectId,
    ownerId,
    type: 'music-export',
    status: 'queued',
    progress: 0,
    stage: 'Waiting for the renderer',
    params,
  });
  queue.push(job.id);
  setImmediate(drain);
  return job;
}

async function drain() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const id = queue.shift();
      const job = await MotionJob.findByPk(id);
      if (!job || job.status !== 'queued') continue;
      await runJob(job);
    }
  } finally {
    running = false;
  }
}

async function runJob(job) {
  await job.update({ status: 'running', startedAt: new Date(), stage: 'Loading project', progress: 5 });
  try {
    const file = await FileRecord.findByPk(job.projectId);
    if (!file || file.kind !== 'music') throw new Error('Project not found');
    const owner = await User.findByPk(job.ownerId);
    if (!owner) throw new Error('Owner not found');
    const project = normalizeProject(JSON.parse(file.content || '{}'));
    await job.update({ stage: 'Rendering audio', progress: 25 });
    const result = await exportMusicProject({
      project,
      owner,
      options: job.params?.options || {},
      purpose: 'mcp',
      projectName: file.filename,
    });
    await job.update({
      status: 'done',
      progress: 100,
      stage: 'Finished',
      outputFileId: result.file.id,
      result: {
        filename: result.filename,
        mime: result.mime,
        format: result.format,
        seconds: result.seconds,
        sampleRate: result.sampleRate,
        bitDepth: result.bitDepth,
        rms: result.rms,
        peak: result.peak,
        stems: result.stems || null,
        downloadUrl: `/api/music/jobs/${job.id}/download`,
      },
      finishedAt: new Date(),
    });
  } catch (err) {
    await MotionJob.update({
      status: 'failed',
      error: String(err?.message || err).slice(0, 4000),
      stage: 'failed',
      finishedAt: new Date(),
    }, { where: { id: job.id } });
  }
}

export function jobJson(job) {
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    progress: Math.round(Number(job.progress) || 0),
    stage: job.stage,
    error: job.error,
    params: job.params,
    result: job.result,
    outputFileId: job.outputFileId,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
    downloadUrl: job.outputFileId ? `/api/music/jobs/${job.id}/download` : null,
  };
}

/* ------------------------------------------------------------------------- */
/* Cross-app export                                                          */
/* ------------------------------------------------------------------------- */

/** Create a Motion project whose music track contains the rendered audio. */
export async function musicToMotion({ audioFile, project, owner, seconds }) {
  const { newProject } = await import('../../public/motion/schema.mjs');
  const content = newProject({ width: 1920, height: 1080, duration: Math.max(1000, Math.round(seconds * 1000000)) });
  content.name = `${project.name} — Motion`;
  const track = content.tracks.find((t) => t.name === 'Music') || content.tracks.find((t) => t.type === 'audio');
  const file = await FileRecord.create({
    id: nanoid(12),
    slug: nanoid(10),
    filename: `${safeName(project.name)}.motion`,
    mime: 'application/x-cascade-video',
    size: Buffer.byteLength(JSON.stringify(content)),
    ownerId: owner.id,
    ownerName: owner.username,
    kind: 'video',
    content: JSON.stringify(content),
    version: 1,
  });
  const settings = await getSettings();
  try {
    const { ingestFile } = await import('../motion/assets.js');
    const { asset } = await ingestFile({
      file: audioFile,
      project: file,
      owner,
      settings: settings.motion,
      source: 'music',
      name: audioFile.filename,
    });
    const motionSeconds = Math.max(1, Math.round(seconds));
    content.duration = motionSeconds * 1000000;
    content.tracks.find((t) => t.id === track.id).name = 'Music';
    content.clips.push({
      id: `clip_${nanoid(8)}`,
      trackId: track.id,
      type: 'audio',
      name: audioFile.filename,
      assetId: asset.id,
      start: 0,
      duration: motionSeconds * 1000000,
      inPoint: 0,
      speed: 1,
      volume: 1,
      opacity: 1,
      effects: [],
      enabled: true,
    });
    await file.update({ content: JSON.stringify(content), size: Buffer.byteLength(JSON.stringify(content)) });
    return { file, assetId: asset.id };
  } catch (err) {
    console.warn('[music] Motion import failed:', err.message);
    await file.destroy();
    throw new Error(`Could not attach the audio to a Motion project: ${err.message}`);
  }
}

/** Create a Game Studio project that plays the rendered song as music. */
export async function musicToGame({ audioFile, project, owner, seconds }) {
  const { blankProject, graphNode, graphEdge, gameScript } = await import('../../public/game/schema.mjs');
  const game = blankProject(`${project.name} — Soundtrack`, '2d');
  const assetId = `audio_${nanoid(10)}`;
  game.assets.push({
    id: assetId,
    name: audioFile.filename,
    type: 'audio',
    src: `/f/${audioFile.id}/raw`,
    mime: audioFile.mime || 'audio/wav',
  });
  const start = graphNode('event.start', 120, 200);
  const music = graphNode('action.playMusic', 420, 200, { assetId });
  game.scripts.push(gameScript({
    name: 'Play soundtrack',
    trigger: 'start',
    graph: { nodes: [start, music], edges: [graphEdge(start.id, 'next', music.id, 'exec')] },
  }));
  const content = JSON.stringify(game);
  const file = await FileRecord.create({
    id: nanoid(12),
    slug: nanoid(10),
    filename: `${safeName(project.name)}.game`,
    mime: 'application/x-cascade-game',
    size: Buffer.byteLength(content),
    ownerId: owner.id,
    ownerName: owner.username,
    kind: 'game',
    content,
    version: 1,
  });
  return { file, assetId };
}

export { secondsPerBeat, projectEndBeat };
