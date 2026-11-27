import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { WebSocket, WebSocketServer } from 'ws';
import {
  ALLOWED_IMAGE_EXTENSIONS,
  ALLOWED_IMAGE_MIMES,
  ALLOWED_VIDEO_EXTENSIONS,
  ALLOWED_VIDEO_MIMES,
  DEFAULT_YOUTUBE_RTMP_URL,
  MAX_STORAGE_MB,
  MAX_THUMBNAIL_BYTES,
  MAX_UPLOAD_MB,
  PORT,
  THUMBNAILS_DIR,
  VIDEOS_DIR,
  ensureDirectories,
} from './server/config.ts';
import {
  computeDestinationFingerprint,
  encryptSecret,
  getEncryptionMode,
  maskStreamKey,
} from './server/crypto.ts';
import { checkBinaryVersion, generateVideoThumbnail, probeVideoFile } from './server/ffprobe.ts';
import { store } from './server/store.ts';
import { streamManager } from './server/streamManager.ts';
import {
  isValidImageFile,
  resolveSafeThumbnailPath,
  resolveSafeVideoPath,
  validateQualityPreset,
  validateRtmpUrl,
  validateStreamKey,
} from './server/validation.ts';
import type { SystemInfo, VideoAsset, WsServerEvent } from './src/types/streaming.ts';

dotenv.config();
ensureDirectories();

const SERVER_STARTED_AT = new Date().toISOString();
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
const MAX_STORAGE_BYTES = MAX_STORAGE_MB * 1024 * 1024;

let cachedFfmpegInfo: { available: boolean; version: string } = {
  available: false,
  version: 'Checking...',
};
let cachedFfprobeInfo: { available: boolean; version: string } = {
  available: false,
  version: 'Checking...',
};

async function refreshSystemBinaries(): Promise<void> {
  const [ffmpeg, ffprobe] = await Promise.all([
    checkBinaryVersion('ffmpeg'),
    checkBinaryVersion('ffprobe'),
  ]);
  cachedFfmpegInfo = ffmpeg;
  cachedFfprobeInfo = ffprobe;
}

function buildSystemInfo(): SystemInfo {
  return {
    ffmpegAvailable: cachedFfmpegInfo.available,
    ffmpegVersion: cachedFfmpegInfo.version,
    ffprobeAvailable: cachedFfprobeInfo.available,
    nodeVersion: process.version,
    serverStartedAt: SERVER_STARTED_AT,
    uptimeSec: Math.round(process.uptime()),
    activeWorkersCount: streamManager.getActiveWorkerCount(),
    encryptionMode: getEncryptionMode(),
    storageUsedBytes: store.getStorageUsedBytes(),
    storageLimitBytes: MAX_STORAGE_BYTES,
    maxUploadBytes: MAX_UPLOAD_BYTES,
    videoCount: store.getVideos().length,
  };
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    ensureDirectories();
    cb(null, VIDEOS_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeExt = ALLOWED_VIDEO_EXTENSIONS.has(ext) ? ext : '.mp4';
    cb(null, `vid_${Date.now()}_${crypto.randomUUID().slice(0, 8)}${safeExt}`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
      cb(new Error('Unsupported video format. Allowed formats: MP4, MOV, MKV.'));
      return;
    }
    if (file.mimetype && !ALLOWED_VIDEO_MIMES.has(file.mimetype.toLowerCase())) {
      cb(new Error(`Unsupported video MIME type: ${file.mimetype}`));
      return;
    }
    cb(null, true);
  },
});

const thumbnailStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    ensureDirectories();
    cb(null, THUMBNAILS_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeExt = ALLOWED_IMAGE_EXTENSIONS.has(ext) ? ext : '.jpg';
    cb(null, `thumb_${Date.now()}_${crypto.randomUUID().slice(0, 8)}${safeExt}`);
  },
});

const thumbnailUpload = multer({
  storage: thumbnailStorage,
  limits: {
    fileSize: MAX_THUMBNAIL_BYTES,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
      cb(new Error('Unsupported image format. Allowed formats: JPG, PNG, WebP.'));
      return;
    }
    if (file.mimetype && !ALLOWED_IMAGE_MIMES.has(file.mimetype.toLowerCase())) {
      cb(new Error(`Unsupported image MIME type: ${file.mimetype}`));
      return;
    }
    cb(null, true);
  },
});

function deleteThumbnailFileIfExists(filename: string | null | undefined): void {
  if (!filename) return;
  try {
    const thumbPath = resolveSafeThumbnailPath(filename);
    if (fs.existsSync(thumbPath)) {
      fs.unlinkSync(thumbPath);
    }
  } catch {
    // ignore cleanup failures
  }
}

function sendThumbnailFile(
  res: Response,
  filename: string,
  downloadName?: string,
): boolean {
  try {
    const filePath = resolveSafeThumbnailPath(filename);
    if (!fs.existsSync(filePath)) return false;
    const ext = path.extname(filename).toLowerCase();
    const mime =
      ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'no-cache');
    if (downloadName) {
      const safeName = downloadName.replace(/[^a-zA-Z0-9._-]/g, '_');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    }
    fs.createReadStream(filePath).pipe(res);
    return true;
  } catch {
    return false;
  }
}

async function generateAndAttachVideoThumbnail(
  video: VideoAsset,
  timestampSec?: number,
): Promise<VideoAsset> {
  const videoPath = resolveSafeVideoPath(video.storedFilename);
  if (!fs.existsSync(videoPath)) {
    throw new Error('Video file missing on server disk.');
  }

  const thumbFilename = `thumb_${video.id}_${Date.now()}.jpg`;
  const thumbPath = resolveSafeThumbnailPath(thumbFilename);
  const captureTs =
    typeof timestampSec === 'number' && Number.isFinite(timestampSec)
      ? Math.max(0, Math.min(Math.max(0, video.durationSec - 0.1), timestampSec))
      : video.durationSec > 4
        ? Math.min(3, video.durationSec * 0.1)
        : Math.max(0, video.durationSec * 0.25);

  await generateVideoThumbnail(videoPath, thumbPath, captureTs);
  deleteThumbnailFileIfExists(video.thumbnailFilename);

  const updated = store.updateVideo(video.id, {
    thumbnailFilename: thumbFilename,
    thumbnailUpdatedAt: new Date().toISOString(),
  });
  return updated ?? video;
}

async function startServer(): Promise<void> {
  await refreshSystemBinaries();

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  function broadcastWs(event: WsServerEvent): void {
    const encoded = JSON.stringify(event);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(encoded);
      }
    }
  }

  wss.on('connection', (ws) => {
    const initPayload: WsServerEvent = {
      type: 'init',
      payload: {
        streams: store.getPublicStreams(),
        videos: store.getVideos(),
        history: store.getHistory(),
        settings: store.getSettings(),
        logsByStream: streamManager.getAllLogsMap(),
        system: buildSystemInfo(),
      },
    };
    ws.send(JSON.stringify(initPayload));
  });

  streamManager.on('stream:updated', (stream) => {
    broadcastWs({ type: 'stream:updated', payload: stream });
    broadcastWs({ type: 'system:updated', payload: buildSystemInfo() });
  });
  streamManager.on('stream:telemetry', (payload) => {
    broadcastWs({ type: 'stream:telemetry', payload });
  });
  streamManager.on('stream:log', (entry) => {
    broadcastWs({ type: 'stream:log', payload: entry });
  });
  streamManager.on('history:updated', (history) => {
    broadcastWs({ type: 'history:updated', payload: history });
  });

  // Health & System
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, ffmpeg: cachedFfmpegInfo.available });
  });

  app.get('/api/system/info', (_req, res) => {
    res.json(buildSystemInfo());
  });

  // Videos API
  app.get('/api/videos', (_req, res) => {
    res.json({
      videos: store.getVideos(),
      storageUsedBytes: store.getStorageUsedBytes(),
      storageLimitBytes: MAX_STORAGE_BYTES,
    });
  });

  app.post('/api/videos/upload', (req, res, next) => {
    const used = store.getStorageUsedBytes();
    if (used >= MAX_STORAGE_BYTES) {
      res.status(413).json({
        error: `Server storage quota reached (${MAX_STORAGE_MB} MB). Delete unused videos before uploading.`,
      });
      return;
    }

    upload.single('video')(req, res, async (err) => {
      if (err) {
        if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({
            error: `File exceeds the maximum allowed upload size of ${MAX_UPLOAD_MB} MB.`,
          });
          return;
        }
        res.status(400).json({ error: err.message || 'Video upload failed.' });
        return;
      }

      if (!req.file) {
        res.status(400).json({ error: 'No video file provided in "video" field.' });
        return;
      }

      const filePath = resolveSafeVideoPath(req.file.filename);
      const projectedTotal = store.getStorageUsedBytes() + req.file.size;
      if (projectedTotal > MAX_STORAGE_BYTES) {
        fs.unlink(filePath, () => {});
        res.status(413).json({
          error: `Uploading this file exceeds the ${MAX_STORAGE_MB} MB total server storage quota.`,
        });
        return;
      }

      try {
        const meta = await probeVideoFile(filePath);
        const video: VideoAsset = {
          id: `vid_${crypto.randomUUID().slice(0, 8)}`,
          originalName: path.basename(req.file.originalname).slice(0, 180),
          storedFilename: req.file.filename,
          mimeType: req.file.mimetype || 'video/mp4',
          sizeBytes: req.file.size,
          durationSec: meta.durationSec,
          width: meta.width,
          height: meta.height,
          fps: meta.fps,
          videoCodec: meta.videoCodec,
          audioCodec: meta.audioCodec,
          hasAudio: meta.hasAudio,
          bitrateKbps: meta.bitrateKbps,
          uploadedAt: new Date().toISOString(),
        };

        store.addVideo(video);
        try {
          await generateAndAttachVideoThumbnail(video);
        } catch {
          // Non-fatal: video still uploads even if frame extraction fails
        }
        const refreshed = store.getVideoById(video.id) ?? video;
        broadcastWs({ type: 'videos:updated', payload: store.getVideos() });
        broadcastWs({ type: 'system:updated', payload: buildSystemInfo() });
        res.status(201).json({ video: refreshed });
      } catch (probeErr) {
        fs.unlink(filePath, () => {});
        const message =
          probeErr instanceof Error ? probeErr.message : 'Invalid video file uploaded.';
        res.status(400).json({ error: message });
      }
    });
  });

  app.get('/api/videos/:id/content', (req, res) => {
    const video = store.getVideoById(req.params.id);
    if (!video) {
      res.status(404).json({ error: 'Video not found.' });
      return;
    }

    let filePath: string;
    try {
      filePath = resolveSafeVideoPath(video.storedFilename);
    } catch {
      res.status(400).json({ error: 'Invalid video path.' });
      return;
    }

    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Video file missing on server disk.' });
      return;
    }

    const stat = fs.statSync(filePath);
    const total = stat.size;
    const range = req.headers.range;
    const ext = path.extname(video.storedFilename).toLowerCase();
    const contentType =
      ext === '.mov'
        ? 'video/quicktime'
        : ext === '.mkv'
          ? 'video/x-matroska'
          : 'video/mp4';

    if (range) {
      const match = range.match(/bytes=(\d+)-(\d*)/);
      if (!match) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      const start = Number.parseInt(match[1], 10);
      const end = match[2] ? Math.min(Number.parseInt(match[2], 10), total - 1) : total - 1;
      if (start >= total || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      const chunkSize = end - start + 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': contentType,
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, {
        'Accept-Ranges': 'bytes',
        'Content-Length': total,
        'Content-Type': contentType,
      });
      fs.createReadStream(filePath).pipe(res);
    }
  });

  app.delete('/api/videos/:id', (req, res) => {
    const video = store.getVideoById(req.params.id);
    if (!video) {
      res.status(404).json({ error: 'Video not found.' });
      return;
    }

    if (streamManager.isVideoInUse(video.id)) {
      res.status(409).json({
        error: 'Cannot delete a video that is currently broadcasting live. Stop the stream first.',
      });
      return;
    }

    try {
      const filePath = resolveSafeVideoPath(video.storedFilename);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // ignore missing file cleanup
    }
    deleteThumbnailFileIfExists(video.thumbnailFilename);

    store.deleteVideo(video.id);
    broadcastWs({ type: 'videos:updated', payload: store.getVideos() });
    for (const s of store.getPublicStreams()) {
      broadcastWs({ type: 'stream:updated', payload: s });
    }
    broadcastWs({ type: 'system:updated', payload: buildSystemInfo() });
    res.json({ deleted: true });
  });

  // Video Thumbnails API
  app.get('/api/videos/:id/thumbnail', (req, res) => {
    const video = store.getVideoById(req.params.id);
    if (!video || !video.thumbnailFilename) {
      res.status(404).json({ error: 'Thumbnail not found.' });
      return;
    }
    const downloadName =
      req.query.download === '1'
        ? `${path.parse(video.originalName).name}_thumbnail${path.extname(video.thumbnailFilename)}`
        : undefined;
    if (!sendThumbnailFile(res, video.thumbnailFilename, downloadName)) {
      res.status(404).json({ error: 'Thumbnail file missing on disk.' });
    }
  });

  app.post('/api/videos/:id/thumbnail/capture', async (req, res) => {
    const video = store.getVideoById(req.params.id);
    if (!video) {
      res.status(404).json({ error: 'Video not found.' });
      return;
    }
    const rawTs = (req.body as Record<string, unknown>)?.timestampSec;
    const timestampSec = typeof rawTs === 'number' && Number.isFinite(rawTs) ? rawTs : 1;
    try {
      const updated = await generateAndAttachVideoThumbnail(video, timestampSec);
      broadcastWs({ type: 'videos:updated', payload: store.getVideos() });
      res.json({ video: updated });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to capture thumbnail frame.',
      });
    }
  });

  app.post('/api/videos/:id/thumbnail', (req, res) => {
    const video = store.getVideoById(req.params.id);
    if (!video) {
      res.status(404).json({ error: 'Video not found.' });
      return;
    }
    thumbnailUpload.single('thumbnail')(req, res, (err) => {
      if (err) {
        res.status(400).json({ error: err.message || 'Thumbnail upload failed.' });
        return;
      }
      if (!req.file) {
        res.status(400).json({ error: 'No image file provided in "thumbnail" field.' });
        return;
      }
      const thumbPath = resolveSafeThumbnailPath(req.file.filename);
      if (!isValidImageFile(thumbPath)) {
        fs.unlink(thumbPath, () => {});
        res.status(400).json({ error: 'Uploaded file is not a valid JPG, PNG, or WebP image.' });
        return;
      }
      deleteThumbnailFileIfExists(video.thumbnailFilename);
      const updated = store.updateVideo(video.id, {
        thumbnailFilename: req.file.filename,
        thumbnailUpdatedAt: new Date().toISOString(),
      })!;
      broadcastWs({ type: 'videos:updated', payload: store.getVideos() });
      res.json({ video: updated });
    });
  });

  // Streams API
  app.get('/api/streams', (_req, res) => {
    res.json({ streams: store.getPublicStreams() });
  });

  app.post('/api/streams', (req, res) => {
    const body = req.body as Record<string, unknown>;
    const title =
      typeof body.title === 'string' && body.title.trim()
        ? body.title.trim().slice(0, 100)
        : `Stream Channel ${store.getPublicStreams().length + 1}`;

    const rawRtmpUrl =
      typeof body.rtmpUrl === 'string' && body.rtmpUrl.trim()
        ? body.rtmpUrl
        : store.getSettings().defaultRtmpUrl || DEFAULT_YOUTUBE_RTMP_URL;

    const rtmpCheck = validateRtmpUrl(rawRtmpUrl);
    if (!rtmpCheck.valid || !rtmpCheck.normalized) {
      res.status(400).json({ error: rtmpCheck.error });
      return;
    }

    let encryptedStreamKey: string | null = null;
    let maskedStreamKey = '';
    let destinationFingerprint: string | null = null;

    if (typeof body.streamKey === 'string' && body.streamKey.trim()) {
      const keyCheck = validateStreamKey(body.streamKey);
      if (!keyCheck.valid || !keyCheck.trimmed) {
        res.status(400).json({ error: keyCheck.error });
        return;
      }
      encryptedStreamKey = encryptSecret(keyCheck.trimmed);
      maskedStreamKey = maskStreamKey(keyCheck.trimmed);
      destinationFingerprint = computeDestinationFingerprint(rtmpCheck.normalized, keyCheck.trimmed);
    }

    let videoId: string | null = null;
    if (typeof body.videoId === 'string' && body.videoId.trim()) {
      const video = store.getVideoById(body.videoId.trim());
      if (!video) {
        res.status(400).json({ error: 'Selected video not found.' });
        return;
      }
      videoId = video.id;
    }

    const record = store.createStream({
      title,
      rtmpUrl: rtmpCheck.normalized,
      encryptedStreamKey,
      maskedStreamKey,
      destinationFingerprint,
      videoId,
      loop: typeof body.loop === 'boolean' ? body.loop : true,
      quality: validateQualityPreset(body.quality),
      fps: body.fps === 60 ? 60 : 30,
      autoReconnect:
        typeof body.autoReconnect === 'boolean'
          ? body.autoReconnect
          : store.getSettings().autoReconnectDefault,
      status: 'OFFLINE',
      desiredState: 'stopped',
      lastError: null,
      startedAt: null,
      lastLiveAt: null,
      reconnectCount: 0,
      pid: null,
    });

    const pub = store.toPublicStream(record);
    broadcastWs({ type: 'stream:updated', payload: pub });
    res.status(201).json({ stream: pub });
  });

  app.patch('/api/streams/:id', (req, res) => {
    const existing = store.getStreamById(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Stream not found.' });
      return;
    }

    if (existing.status === 'LIVE' || existing.status === 'CONNECTING' || existing.status === 'RECONNECTING') {
      res.status(409).json({
        error: 'Stop the active broadcast before modifying stream configuration.',
      });
      return;
    }

    const body = req.body as Record<string, unknown>;
    const patch: Partial<typeof existing> = {};

    if (typeof body.title === 'string') {
      patch.title = body.title.trim().slice(0, 100) || existing.title;
    }

    let nextRtmpUrl = existing.rtmpUrl;
    if (typeof body.rtmpUrl === 'string') {
      const rtmpCheck = validateRtmpUrl(body.rtmpUrl);
      if (!rtmpCheck.valid || !rtmpCheck.normalized) {
        res.status(400).json({ error: rtmpCheck.error });
        return;
      }
      nextRtmpUrl = rtmpCheck.normalized;
      patch.rtmpUrl = nextRtmpUrl;
    }

    if (typeof body.streamKey === 'string' && body.streamKey.trim().length > 0) {
      const keyCheck = validateStreamKey(body.streamKey);
      if (!keyCheck.valid || !keyCheck.trimmed) {
        res.status(400).json({ error: keyCheck.error });
        return;
      }
      patch.encryptedStreamKey = encryptSecret(keyCheck.trimmed);
      patch.maskedStreamKey = maskStreamKey(keyCheck.trimmed);
      patch.destinationFingerprint = computeDestinationFingerprint(nextRtmpUrl, keyCheck.trimmed);
    }

    if (body.clearStreamKey === true) {
      patch.encryptedStreamKey = null;
      patch.maskedStreamKey = '';
      patch.destinationFingerprint = null;
    }

    if (body.videoId === null) {
      patch.videoId = null;
    } else if (typeof body.videoId === 'string' && body.videoId.trim()) {
      const video = store.getVideoById(body.videoId.trim());
      if (!video) {
        res.status(400).json({ error: 'Selected video not found.' });
        return;
      }
      patch.videoId = video.id;
    }

    if (typeof body.loop === 'boolean') {
      patch.loop = body.loop;
    }
    if (body.quality !== undefined) {
      patch.quality = validateQualityPreset(body.quality);
    }
    if (body.fps === 30 || body.fps === 60) {
      patch.fps = body.fps;
    }
    if (typeof body.autoReconnect === 'boolean') {
      patch.autoReconnect = body.autoReconnect;
    }

    patch.lastError = null;
    if (existing.status === 'ERROR') {
      patch.status = 'OFFLINE';
    }

    const updated = store.updateStream(existing.id, patch)!;
    const pub = store.toPublicStream(updated);
    broadcastWs({ type: 'stream:updated', payload: pub });
    res.json({ stream: pub });
  });

  app.delete('/api/streams/:id', (req, res) => {
    const existing = store.getStreamById(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Stream not found.' });
      return;
    }

    if (existing.status === 'LIVE' || existing.status === 'CONNECTING' || existing.status === 'RECONNECTING') {
      res.status(409).json({ error: 'Stop the active stream before deleting it.' });
      return;
    }

    if (store.getPublicStreams().length <= 1) {
      res.status(400).json({ error: 'At least one stream configuration must remain.' });
      return;
    }

    deleteThumbnailFileIfExists(existing.thumbnailFilename);
    store.deleteStream(existing.id);
    broadcastWs({ type: 'stream:deleted', payload: { id: existing.id } });
    res.json({ deleted: true });
  });

  // Stream Thumbnails API
  app.get('/api/streams/:id/thumbnail', (req, res) => {
    const stream = store.getStreamById(req.params.id);
    if (!stream) {
      res.status(404).json({ error: 'Stream not found.' });
      return;
    }
    const video = stream.videoId ? store.getVideoById(stream.videoId) : undefined;
    const filename = stream.thumbnailFilename || video?.thumbnailFilename;
    if (!filename) {
      res.status(404).json({ error: 'No thumbnail configured for this stream.' });
      return;
    }
    const downloadName =
      req.query.download === '1'
        ? `${stream.title}_thumbnail${path.extname(filename)}`
        : undefined;
    if (!sendThumbnailFile(res, filename, downloadName)) {
      res.status(404).json({ error: 'Thumbnail file missing on disk.' });
    }
  });

  app.post('/api/streams/:id/thumbnail', (req, res) => {
    const existing = store.getStreamById(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Stream not found.' });
      return;
    }
    thumbnailUpload.single('thumbnail')(req, res, (err) => {
      if (err) {
        res.status(400).json({ error: err.message || 'Thumbnail upload failed.' });
        return;
      }
      if (!req.file) {
        res.status(400).json({ error: 'No image file provided in "thumbnail" field.' });
        return;
      }
      const thumbPath = resolveSafeThumbnailPath(req.file.filename);
      if (!isValidImageFile(thumbPath)) {
        fs.unlink(thumbPath, () => {});
        res.status(400).json({ error: 'Uploaded file is not a valid JPG, PNG, or WebP image.' });
        return;
      }
      deleteThumbnailFileIfExists(existing.thumbnailFilename);
      const updated = store.updateStream(existing.id, {
        thumbnailFilename: req.file.filename,
        thumbnailUpdatedAt: new Date().toISOString(),
      })!;
      const pub = store.toPublicStream(updated);
      broadcastWs({ type: 'stream:updated', payload: pub });
      res.json({ stream: pub });
    });
  });

  app.delete('/api/streams/:id/thumbnail', (req, res) => {
    const existing = store.getStreamById(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Stream not found.' });
      return;
    }
    deleteThumbnailFileIfExists(existing.thumbnailFilename);
    const updated = store.updateStream(existing.id, {
      thumbnailFilename: null,
      thumbnailUpdatedAt: new Date().toISOString(),
    })!;
    const pub = store.toPublicStream(updated);
    broadcastWs({ type: 'stream:updated', payload: pub });
    res.json({ stream: pub });
  });

  // Stream Control Actions
  app.post('/api/streams/:id/start', async (req, res) => {
    try {
      const stream = await streamManager.startStream(req.params.id);
      res.json({ stream });
    } catch (err) {
      const status =
        err && typeof err === 'object' && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 500;
      const message = err instanceof Error ? err.message : 'Failed to start stream.';
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/streams/:id/stop', async (req, res) => {
    try {
      const stream = await streamManager.stopStream(req.params.id);
      res.json({ stream });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to stop stream.';
      res.status(404).json({ error: message });
    }
  });

  app.post('/api/streams/:id/restart', async (req, res) => {
    try {
      const stream = await streamManager.restartStream(req.params.id);
      res.json({ stream });
    } catch (err) {
      const status =
        err && typeof err === 'object' && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 500;
      const message = err instanceof Error ? err.message : 'Failed to restart stream.';
      res.status(status).json({ error: message });
    }
  });

  app.get('/api/streams/:id/logs', (req, res) => {
    res.json({ logs: streamManager.getLogs(req.params.id) });
  });

  app.delete('/api/streams/:id/logs', (req, res) => {
    streamManager.clearLogs(req.params.id);
    res.json({ cleared: true });
  });

  // History & Settings
  app.get('/api/history', (_req, res) => {
    res.json({ history: store.getHistory() });
  });

  app.get('/api/settings', (_req, res) => {
    res.json({ settings: store.getSettings() });
  });

  app.patch('/api/settings', (req, res) => {
    const body = req.body as Record<string, unknown>;
    const patch: Partial<ReturnType<typeof store.getSettings>> = {};

    if (typeof body.defaultRtmpUrl === 'string') {
      const check = validateRtmpUrl(body.defaultRtmpUrl);
      if (!check.valid || !check.normalized) {
        res.status(400).json({ error: check.error });
        return;
      }
      patch.defaultRtmpUrl = check.normalized;
    }

    if (typeof body.autoReconnectDefault === 'boolean') {
      patch.autoReconnectDefault = body.autoReconnectDefault;
    }
    if (typeof body.maxReconnectAttempts === 'number' && Number.isFinite(body.maxReconnectAttempts)) {
      patch.maxReconnectAttempts = Math.max(0, Math.min(100, Math.round(body.maxReconnectAttempts)));
    }
    if (typeof body.reconnectBaseDelaySec === 'number' && Number.isFinite(body.reconnectBaseDelaySec)) {
      patch.reconnectBaseDelaySec = Math.max(2, Math.min(60, Math.round(body.reconnectBaseDelaySec)));
    }

    const updated = store.updateSettings(patch);
    broadcastWs({ type: 'settings:updated', payload: updated });
    res.json({ settings: updated });
  });

  // API error handler
  app.use('/api', (err: Error, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ error: err.message || 'Internal server error.' });
  });

  // Mount Vite in dev or serve dist/ in production
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', async () => {
    console.log(`LoopCast Studio server running on http://0.0.0.0:${PORT}`);
    // Backfill thumbnails for any previously uploaded videos
    for (const v of store.getVideos()) {
      const hasFile =
        v.thumbnailFilename && fs.existsSync(resolveSafeThumbnailPath(v.thumbnailFilename));
      if (!hasFile) {
        try {
          await generateAndAttachVideoThumbnail(v);
        } catch {
          // ignore if video is missing
        }
      }
    }
    broadcastWs({ type: 'videos:updated', payload: store.getVideos() });
    await streamManager.bootstrapRecovery();
  });

  const handleShutdown = () => {
    streamManager.shutdownForServerRestart();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2500).unref();
  };

  process.on('SIGTERM', handleShutdown);
  process.on('SIGINT', handleShutdown);
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
