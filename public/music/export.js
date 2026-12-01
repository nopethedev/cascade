/* Cascade Music Studio — browser offline export.
 *
 * The native OfflineAudioContext renders the same graph builder used for live
 * playback, so the exported file contains exactly what the transport played:
 * every instrument, automation lane and mixer effect. The resulting WAV is
 * uploaded for FFmpeg transcoding (MP3/FLAC/AAC/OGG) and stored in Cascade
 * Files. */

import { createGraph, scheduleProject } from './engine.mjs';
import { projectEndBeat, secondsPerBeat } from './schema.mjs';
import { encodeWav } from './dsp.mjs';

async function fetchAssetBytes(asset, projectId, shareToken) {
  const url = asset.libraryId
    ? `/api/music/library/${encodeURIComponent(asset.libraryId)}`
    : shareToken
      ? `/s/${encodeURIComponent(shareToken)}/audio/${encodeURIComponent(asset.id)}`
      : `/api/music/projects/${encodeURIComponent(projectId)}/audio/${encodeURIComponent(asset.id)}`;
  const response = await fetch(url, { credentials: 'same-origin' });
  if (!response.ok) throw new Error(`Could not load sample “${asset.name}”`);
  return response.arrayBuffer();
}

export async function loadAssetMap(ctx, project, { projectId, shareToken, cache = new Map() } = {}) {
  const assets = new Map();
  for (const asset of project.assets || []) {
    try {
      let bytes = cache.get(asset.id);
      if (!bytes) {
        bytes = await fetchAssetBytes(asset, projectId, shareToken);
        cache.set(asset.id, bytes);
      }
      const buffer = await ctx.decodeAudioData(bytes.slice(0));
      assets.set(asset.id, buffer);
    } catch (err) {
      console.warn(`[music] sample ${asset.id}: ${err.message}`);
    }
  }
  return { assets, cache };
}

export function renderBounds(project, { loopOnly = false } = {}) {
  const loop = project.loop || {};
  if (loopOnly && loop.enabled !== false && Number(loop.end) > Number(loop.start)) {
    return { fromBeat: Number(loop.start) || 0, toBeat: Number(loop.end) };
  }
  return { fromBeat: 0, toBeat: projectEndBeat(project) };
}

export async function renderProject(project, options = {}) {
  const {
    projectId,
    shareToken,
    sampleRate = 48000,
    loopOnly = false,
    soloTrackId = null,
    tail = 2.5,
    cache = new Map(),
    onStage = () => {},
  } = options;
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!Ctx) throw new Error('This browser cannot render audio offline.');
  const { fromBeat, toBeat } = renderBounds(project, { loopOnly });
  const spb = secondsPerBeat(project);
  const seconds = Math.max(0.1, (toBeat - fromBeat) * spb + tail);
  const frames = Math.max(1, Math.ceil(seconds * sampleRate));
  onStage({ stage: 'Loading samples' });
  const ctx = new Ctx(2, frames, sampleRate);
  const { assets, cache: nextCache } = await loadAssetMap(ctx, project, { projectId, shareToken, cache });
  onStage({ stage: 'Rendering mix' });
  const graph = createGraph(ctx, project, { assets, soloTrackId });
  scheduleProject(ctx, project, graph, {
    fromBeat,
    toBeat,
    timeAtBeat: (beat) => (beat - fromBeat) * spb,
  });
  const rendered = await ctx.startRendering();
  graph.cleanup();
  onStage({ stage: 'Encoding WAV' });
  return {
    channels: [rendered.getChannelData(0), rendered.getChannelData(1)],
    sampleRate,
    seconds: rendered.duration,
    fromBeat,
    toBeat,
    cache: nextCache,
  };
}

export async function renderStems(project, options = {}) {
  const stems = [];
  const cache = options.cache || new Map();
  for (const track of project.tracks) {
    const result = await renderProject(project, {
      ...options,
      soloTrackId: track.id,
      cache,
      onStage: (info) => options.onStage?.({ ...info, track: track.name }),
    });
    const label = `${String(project.tracks.indexOf(track) + 1).padStart(2, '0')} ${track.name}`;
    stems.push({ label, ...result });
  }
  return stems;
}

export function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export async function uploadRender(projectId, { wavs, format = 'wav', sampleRate = 48000, bitDepth = 16, bitrate = 256, stems = false, filename = 'Song', labels = [] } = {}) {
  const form = new FormData();
  wavs.forEach((wav, index) => {
    form.append('wav', new Blob([wav], { type: 'audio/wav' }), `${labels[index] || `stem-${index + 1}`}.wav`);
  });
  form.append('format', format);
  form.append('sampleRate', String(sampleRate));
  form.append('bitDepth', String(bitDepth));
  form.append('bitrate', String(bitrate));
  form.append('stems', stems ? '1' : '0');
  form.append('filename', filename);
  form.append('labels', JSON.stringify(labels));
  const response = await fetch(`/api/music/projects/${encodeURIComponent(projectId)}/audio`, {
    method: 'POST',
    body: form,
    credentials: 'same-origin',
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || 'Could not save the export');
  return body;
}

export function wavBytes(channels, sampleRate, bitDepth) {
  return new Uint8Array(encodeWav(channels, sampleRate, bitDepth));
}

export async function renderAndDownload(project, { projectId, sampleRate, bitDepth, loopOnly, filename, onStage }) {
  const result = await renderProject(project, { projectId, sampleRate, loopOnly, onStage });
  const bytes = wavBytes(result.channels, sampleRate, bitDepth);
  downloadBlob(`${filename || project.name}.wav`, new Blob([bytes], { type: 'audio/wav' }));
  return result;
}
