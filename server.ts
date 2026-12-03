import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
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
  HOSTING_ENVIRONMENT,
  IS_EPHEMERAL_SANDBOX,
  MAX_STORAGE_MB,
  MAX_THUMBNAIL_BYTES,
  MAX_UPLOAD_MB,
  PORT,
  THUMBNAILS_DIR,
  UPLOAD_CHUNK_BYTES,
  VIDEOS_DIR,
  ensureDirectories,
  getEffectiveCpuCount,
} from './server/config.ts';
import {
  computeDestinationFingerprint,
  encryptSecret,
  getEncryptionMode,
  maskStreamKey,
} from './server/crypto.ts';
import {
  checkBinaryVersion,
  generateVideoThumbnail,
  prepareYoutubeThumbnailBuffer,
  probeVideoFile,
} from './server/ffprobe.ts';
import { store } from './server/store.ts';
import { streamManager } from './server/streamManager.ts';
import {
  isValidImageFile,
  resolveSafeThumbnailPath,
  resolveSafeVideoPath,
  validateQualityPreset,
  validateRtmpUrl,
  validateStreamKey,
  validateVerticalFitMode,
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
    cpuCount: Math.round(getEffectiveCpuCount() * 10) / 10,
    isEphemeralPreview: IS_EPHEMERAL_SANDBOX,
    hostingEnvironment: HOSTING_ENVIRONMENT,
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

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function extractYoutubeVideoId(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const vParam = parsed.searchParams.get('v');
    if (vParam && /^[A-Za-z0-9_-]{11}$/.test(vParam)) return vParam;
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    if (last && /^[A-Za-z0-9_-]{11}$/.test(last)) return last;
  } catch {
    // not a URL
  }
  return null;
}

function formatYoutubeApiError(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: {
        message?: string;
        errors?: Array<{ reason?: string; message?: string }>;
      };
    };
    const reason = parsed.error?.errors?.[0]?.reason;
    const msg = parsed.error?.message || parsed.error?.errors?.[0]?.message;
    if (reason === 'accessNotConfigured') {
      return 'YouTube Data API v3 is not enabled yet for this Google Cloud project. Enable YouTube Data API v3 in Google Cloud Console or download the 1280×720 image for YouTube Studio.';
    }
    if (reason === 'liveStreamingNotEnabled') {
      return 'Live streaming is not enabled on this YouTube channel yet.';
    }
    if (reason === 'forbidden' || status === 403) {
      return msg || 'Permission denied updating thumbnail on YouTube. Make sure you own this live broadcast and custom thumbnails are verified on your YouTube channel.';
    }
    if (msg) return msg;
  } catch {
    // ignore JSON parse failure
  }
  return `YouTube API request failed (HTTP ${status}).`;
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  const activePreviewStops = new Set<() => void>();

  let observedPublicOrigin: string | null = null;
  const capturePublicOrigin = (req: Request): void => {
    if (observedPublicOrigin || req.query?.keepalive) return;
    const rawHost = (req.get('x-forwarded-host') || req.get('host') || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    if (!rawHost) return;
    const hostWithoutPort = rawHost.replace(/:\d+$/, '');
    // Reject loopback, private/metadata IPs, and single-label internal hostnames (SSRF guard)
    if (
      !hostWithoutPort.includes('.') ||
      /^\d{1,3}(\.\d{1,3}){3}$/.test(hostWithoutPort) ||
      hostWithoutPort.includes(':') ||
      hostWithoutPort === 'localhost' ||
      hostWithoutPort.endsWith('.internal') ||
      hostWithoutPort.endsWith('.local') ||
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{1,5})?$/.test(
        rawHost,
      )
    ) {
      return;
    }
    const protoHeader = (req.get('x-forwarded-proto') || req.protocol || 'https')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const proto = protoHeader === 'http' ? 'http' : 'https';
    observedPublicOrigin = `${proto}://${rawHost}`;
  };

  app.use((req, _res, next) => {
    capturePublicOrigin(req);
    next();
  });

  app.use('/api', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });
  app.use(express.json({ limit: '1mb' }));

  const server = http.createServer(app);
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 0;
  const wss = new WebSocketServer({ noServer: true });
  const wsAlive = new WeakMap<WebSocket, boolean>();

  const attachWsUpgrade = (httpSrv: http.Server) => {
    httpSrv.on('upgrade', (request, socket, head) => {
      const pathname = (request.url || '').split('?')[0];
      if (pathname !== '/ws') {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    });
  };
  attachWsUpgrade(server);

  function broadcastWs(event: WsServerEvent): void {
    const encoded = JSON.stringify(event);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(encoded);
      }
    }
  }

  wss.on('connection', (ws) => {
    wsAlive.set(ws, true);
    ws.on('pong', () => {
      wsAlive.set(ws, true);
    });
    ws.on('message', (data) => {
      wsAlive.set(ws, true);
      try {
        const msg = JSON.parse(data.toString('utf8')) as { type?: string };
        if (msg?.type === 'ping' && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        }
      } catch {
        // ignore non-JSON frames
      }
    });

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

  const wsHeartbeatTimer = setInterval(() => {
    for (const client of wss.clients) {
      if (wsAlive.get(client) === false) {
        client.terminate();
        continue;
      }
      wsAlive.set(client, false);
      if (client.readyState === WebSocket.OPEN) {
        client.ping();
      }
    }
  }, 25_000);
  wsHeartbeatTimer.unref();

  const rawEnvUrl = (
    process.env.APP_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    (process.env.FLY_APP_NAME ? `https://${process.env.FLY_APP_NAME}.fly.dev` : '')
  )
    .trim()
    .replace(/\/+$/, '');
  const validEnvAppUrl =
    /^https?:\/\//i.test(rawEnvUrl) && !rawEnvUrl.includes('MY_APP_URL') ? rawEnvUrl : null;

  const cloudKeepaliveTimer = setInterval(() => {
    if (!streamManager.hasRunningStreams()) return;
    const targets = new Set<string>();
    if (observedPublicOrigin) targets.add(observedPublicOrigin);
    if (validEnvAppUrl) targets.add(validEnvAppUrl);
    targets.add(`http://127.0.0.1:${PORT}`);
    for (const origin of targets) {
      void fetch(`${origin}/api/health?keepalive=server`, {
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
    }
  }, 60_000);
  cloudKeepaliveTimer.unref();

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

  // Health, Bootstrap & System
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      ffmpeg: cachedFfmpegInfo.available,
      activeWorkers: streamManager.getActiveWorkerCount(),
    });
  });

  app.get('/api/bootstrap', (_req, res) => {
    res.json({
      streams: store.getPublicStreams(),
      videos: store.getVideos(),
      history: store.getHistory(),
      settings: store.getSettings(),
      logsByStream: streamManager.getAllLogsMap(),
      system: buildSystemInfo(),
    });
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
          videoDurationSec: meta.videoDurationSec,
          audioDurationSec: meta.audioDurationSec,
          isVfr: meta.isVfr,
          keyframeIntervalSec: meta.keyframeIntervalSec,
          hasDisplayRotation: meta.hasDisplayRotation,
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

  // Chunked Resumable Video Upload API (bypasses Cloud Run 32 MB single-request limit for 1 GB+ videos)
  interface ChunkUploadSession {
    id: string;
    originalName: string;
    mimeType: string;
    ext: string;
    tempFilename: string;
    expectedSize: number;
    createdAtMs: number;
  }

  const activeChunkUploads = new Map<string, ChunkUploadSession>();

  const getChunkSession = (uploadId: string): ChunkUploadSession | undefined => {
    const cached = activeChunkUploads.get(uploadId);
    if (cached) return cached;
    if (!/^[a-zA-Z0-9_-]+$/.test(uploadId)) return undefined;
    try {
      const metaPath = resolveSafeVideoPath(`.meta_${uploadId}.json`);
      if (!fs.existsSync(metaPath)) return undefined;
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ChunkUploadSession;
      activeChunkUploads.set(uploadId, parsed);
      return parsed;
    } catch {
      return undefined;
    }
  };

  const saveChunkSession = async (session: ChunkUploadSession): Promise<void> => {
    activeChunkUploads.set(session.id, session);
    const metaPath = resolveSafeVideoPath(`.meta_${session.id}.json`);
    await fs.promises.writeFile(metaPath, JSON.stringify(session), 'utf8');
  };

  const removeChunkSession = (uploadId: string): void => {
    activeChunkUploads.delete(uploadId);
    try {
      const metaPath = resolveSafeVideoPath(`.meta_${uploadId}.json`);
      fs.unlink(metaPath, () => {});
    } catch {
      // ignore
    }
  };

  const resolveUploadVideoExt = (rawFilename: string, mimeType: string): string | null => {
    const rawExt = path.extname(rawFilename).toLowerCase();
    if (ALLOWED_VIDEO_EXTENSIONS.has(rawExt)) return rawExt;
    if (rawExt === '.m4v') return '.mp4';
    const lowerMime = mimeType.toLowerCase();
    if (lowerMime.includes('mp4') || lowerMime.includes('m4v')) return '.mp4';
    if (lowerMime.includes('quicktime')) return '.mov';
    if (lowerMime.includes('matroska')) return '.mkv';
    return null;
  };

  app.post('/api/videos/upload/init', async (req, res) => {
    const body = req.body as Record<string, unknown>;
    const rawFilename = typeof body.filename === 'string' ? body.filename : '';
    const sizeBytes = typeof body.sizeBytes === 'number' ? body.sizeBytes : Number(body.sizeBytes);
    const mimeType = typeof body.mimeType === 'string' && body.mimeType ? body.mimeType : 'video/mp4';

    if (!rawFilename.trim()) {
      res.status(400).json({ error: 'Filename is required.' });
      return;
    }

    const ext = resolveUploadVideoExt(rawFilename, mimeType);
    if (!ext) {
      res.status(400).json({ error: 'Unsupported video format. Allowed formats: MP4, MOV, MKV.' });
      return;
    }

    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
      res.status(400).json({ error: 'Video file appears to be empty.' });
      return;
    }

    if (sizeBytes > MAX_UPLOAD_BYTES) {
      res.status(413).json({
        error: `File exceeds the maximum allowed upload size of ${MAX_UPLOAD_MB} MB.`,
      });
      return;
    }

    const projectedTotal = store.getStorageUsedBytes() + sizeBytes;
    if (projectedTotal > MAX_STORAGE_BYTES) {
      res.status(413).json({
        error: `Uploading this file exceeds the ${MAX_STORAGE_MB} MB total server storage quota. Delete unused videos first.`,
      });
      return;
    }

    const uploadId = `up_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
    const tempFilename = `.tmp_${uploadId}${ext}`;
    const tempPath = resolveSafeVideoPath(tempFilename);
    const baseName = path.basename(rawFilename).slice(0, 180);
    const safeOriginalName = path.extname(baseName) ? baseName : `${baseName}${ext}`;

    try {
      ensureDirectories();
      const fh = await fs.promises.open(tempPath, 'w');
      await fh.close();
      await saveChunkSession({
        id: uploadId,
        originalName: safeOriginalName,
        mimeType,
        ext,
        tempFilename,
        expectedSize: Math.floor(sizeBytes),
        createdAtMs: Date.now(),
      });
      res.status(201).json({
        uploadId,
        chunkSizeBytes: UPLOAD_CHUNK_BYTES,
      });
    } catch (err) {
      fs.unlink(tempPath, () => {});
      removeChunkSession(uploadId);
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to initialize upload storage.',
      });
    }
  });

  app.put(
    '/api/videos/upload/:uploadId/chunk',
    express.raw({ type: () => true, limit: '8mb' }),
    async (req, res) => {
      const session = getChunkSession(req.params.uploadId);
      if (!session) {
        res.status(404).json({ error: 'Upload session expired or not found.' });
        return;
      }

      const offset = Number(req.query.offset);
      if (!Number.isInteger(offset) || offset < 0 || offset >= session.expectedSize) {
        res.status(400).json({ error: 'Invalid chunk byte offset.' });
        return;
      }

      const chunk = req.body;
      if (!Buffer.isBuffer(chunk) || chunk.length === 0) {
        res.status(400).json({ error: 'Empty chunk payload.' });
        return;
      }

      if (offset + chunk.length > session.expectedSize) {
        res.status(400).json({ error: 'Chunk exceeds declared file size.' });
        return;
      }

      const tempPath = resolveSafeVideoPath(session.tempFilename);
      let fh: fs.promises.FileHandle | null = null;
      try {
        fh = await fs.promises.open(tempPath, 'r+');
        await fh.write(chunk, 0, chunk.length, offset);
        res.json({ ok: true, offset, bytesWritten: chunk.length });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed writing video chunk to disk.',
        });
      } finally {
        if (fh) {
          await fh.close().catch(() => {});
        }
      }
    },
  );

  app.post('/api/videos/upload/:uploadId/complete', async (req, res) => {
    const session = getChunkSession(req.params.uploadId);
    if (!session) {
      res.status(404).json({ error: 'Upload session expired or not found.' });
      return;
    }

    const tempPath = resolveSafeVideoPath(session.tempFilename);
    const storedFilename = `vid_${Date.now()}_${crypto.randomUUID().slice(0, 8)}${session.ext}`;
    const finalPath = resolveSafeVideoPath(storedFilename);

    try {
      const stat = await fs.promises.stat(tempPath);
      if (stat.size !== session.expectedSize) {
        throw new Error(
          `Incomplete upload (${stat.size} of ${session.expectedSize} bytes received). Please retry.`,
        );
      }

      await fs.promises.rename(tempPath, finalPath);
      removeChunkSession(session.id);

      const meta = await probeVideoFile(finalPath);
      const video: VideoAsset = {
        id: `vid_${crypto.randomUUID().slice(0, 8)}`,
        originalName: session.originalName,
        storedFilename,
        mimeType: session.mimeType,
        sizeBytes: stat.size,
        durationSec: meta.durationSec,
        width: meta.width,
        height: meta.height,
        fps: meta.fps,
        videoCodec: meta.videoCodec,
        audioCodec: meta.audioCodec,
        hasAudio: meta.hasAudio,
        bitrateKbps: meta.bitrateKbps,
        videoDurationSec: meta.videoDurationSec,
        audioDurationSec: meta.audioDurationSec,
        isVfr: meta.isVfr,
        keyframeIntervalSec: meta.keyframeIntervalSec,
        hasDisplayRotation: meta.hasDisplayRotation,
        uploadedAt: new Date().toISOString(),
      };

      store.addVideo(video);
      broadcastWs({ type: 'videos:updated', payload: store.getVideos() });
      broadcastWs({ type: 'system:updated', payload: buildSystemInfo() });
      res.status(201).json({ video });

      // Generate thumbnail asynchronously so large uploads complete instantaneously
      void generateAndAttachVideoThumbnail(video)
        .then(() => {
          broadcastWs({ type: 'videos:updated', payload: store.getVideos() });
        })
        .catch(() => {
          // Non-fatal if frame extraction fails
        });
    } catch (err) {
      removeChunkSession(session.id);
      fs.unlink(tempPath, () => {});
      fs.unlink(finalPath, () => {});
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to finalize uploaded video.',
      });
    }
  });

  app.delete('/api/videos/upload/:uploadId', (req, res) => {
    const session = getChunkSession(req.params.uploadId);
    if (session) {
      removeChunkSession(session.id);
      try {
        const tempPath = resolveSafeVideoPath(session.tempFilename);
        fs.unlink(tempPath, () => {});
      } catch {
        // ignore
      }
    }
    res.json({ cancelled: true });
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
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath, { start, end });
      res.on('close', () => stream.destroy());
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.end();
      });
      stream.pipe(res);
    } else {
      res.writeHead(200, {
        'Accept-Ranges': 'bytes',
        'Content-Length': total,
        'Content-Type': contentType,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath);
      res.on('close', () => stream.destroy());
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.end();
      });
      stream.pipe(res);
    }
  });

  // Universal browser-compatible fragmented MP4 preview for MKV, HEVC, 10-bit, ProRes, or AC3/PCM files
  app.get('/api/videos/:id/preview', (req, res) => {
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

    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    if (req.destroyed || res.writableEnded) {
      return;
    }

    const activeWorkers = streamManager.getActiveWorkerCount();
    const cpuCount = Math.max(1, os.cpus().length || 2);
    if (activeWorkers >= 2 && cpuCount <= 2) {
      res.status(503).json({
        error: 'Preview transcoding is paused while multiple live streams are active to protect broadcast stability.',
      });
      return;
    }

    // Never allow multiple preview FFmpeg processes to stack up and starve live broadcasts
    for (const stopExisting of Array.from(activePreviewStops)) {
      stopExisting();
    }

    const args = ['-hide_banner', '-loglevel', 'error'];
    if (activeWorkers > 0) {
      // Real-time pacing prevents a preview request from saturating 100%+ CPU against active RTMP streams
      args.push('-re');
    }
    args.push('-i', filePath);

    if (!video.hasAudio) {
      args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
      args.push('-map', '0:v:0', '-map', '1:a:0', '-shortest');
    } else {
      args.push('-map', '0:v:0', '-map', '0:a:0?');
    }

    const maxPreviewWidth = activeWorkers > 0 ? 426 : 720;
    const previewCrf = activeWorkers > 0 ? '30' : '27';

    args.push(
      '-vf',
      `scale='min(${maxPreviewWidth}\\,iw)':-2,pad='ceil(iw/2)*2':'ceil(ih/2)*2',format=yuv420p`,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-tune',
      'zerolatency',
      '-threads',
      '1',
      '-profile:v',
      'main',
      '-level',
      '4.1',
      '-crf',
      previewCrf,
      '-g',
      '30',
      '-keyint_min',
      '30',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-movflags',
      'frag_keyframe+empty_moov+default_base_moof',
      '-f',
      'mp4',
      'pipe:1',
    );

    const proc: ChildProcess = spawn('ffmpeg', args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let headersSent = false;
    let clientClosed = false;
    let stderr = '';

    const stopProc = () => {
      if (clientClosed) return;
      clientClosed = true;
      activePreviewStops.delete(stopProc);
      if (!proc.killed && proc.exitCode === null) {
        proc.kill('SIGTERM');
        setTimeout(() => {
          if (!proc.killed && proc.exitCode === null) proc.kill('SIGKILL');
        }, 1200);
      }
    };

    activePreviewStops.add(stopProc);
    req.on('close', stopProc);
    res.on('close', stopProc);

    proc.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 2048) {
        stderr += chunk.toString('utf8');
      }
    });

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (clientClosed) return;
      if (!headersSent) {
        headersSent = true;
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Cache-Control': 'no-store',
        });
      }
      if (!res.write(chunk)) {
        proc.stdout?.pause();
      }
    });

    res.on('drain', () => {
      if (!clientClosed) {
        proc.stdout?.resume();
      }
    });

    proc.on('error', (err) => {
      activePreviewStops.delete(stopProc);
      if (!headersSent && !clientClosed) {
        headersSent = true;
        res.status(500).json({ error: `Failed to start FFmpeg preview: ${err.message}` });
      }
    });

    proc.on('close', (code) => {
      activePreviewStops.delete(stopProc);
      if (clientClosed) return;
      if (!headersSent) {
        headersSent = true;
        res.status(500).json({
          error: stderr.trim() || `FFmpeg preview failed (code ${code ?? 'unknown'}).`,
        });
        return;
      }
      res.end();
    });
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
      verticalFitMode: validateVerticalFitMode(body.verticalFitMode),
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
      playbackPositionSec: 0,
      mediaTimelineSec: 0,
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
      if (existing.videoId !== null) {
        patch.playbackPositionSec = 0;
        patch.mediaTimelineSec = 0;
      }
    } else if (typeof body.videoId === 'string' && body.videoId.trim()) {
      const video = store.getVideoById(body.videoId.trim());
      if (!video) {
        res.status(400).json({ error: 'Selected video not found.' });
        return;
      }
      patch.videoId = video.id;
      if (existing.videoId !== video.id) {
        patch.playbackPositionSec = 0;
        patch.mediaTimelineSec = 0;
      }
    }

    if (typeof body.loop === 'boolean') {
      patch.loop = body.loop;
    }
    if (body.quality !== undefined) {
      patch.quality = validateQualityPreset(body.quality);
    }
    if (body.verticalFitMode !== undefined) {
      patch.verticalFitMode = validateVerticalFitMode(body.verticalFitMode);
    }
    if (body.fps === 30 || body.fps === 60) {
      patch.fps = body.fps;
    }
    if (typeof body.autoReconnect === 'boolean') {
      patch.autoReconnect = body.autoReconnect;
    }
    if (body.youtubeBroadcastId === null) {
      patch.youtubeBroadcastId = null;
      patch.youtubeBroadcastTitle = null;
    } else if (typeof body.youtubeBroadcastId === 'string') {
      const parsedId = extractYoutubeVideoId(body.youtubeBroadcastId);
      if (!parsedId) {
        res.status(400).json({ error: 'Invalid YouTube Broadcast / Video ID or URL.' });
        return;
      }
      patch.youtubeBroadcastId = parsedId;
      if (typeof body.youtubeBroadcastTitle === 'string') {
        patch.youtubeBroadcastTitle = body.youtubeBroadcastTitle.trim().slice(0, 120) || null;
      }
    } else if (typeof body.youtubeBroadcastTitle === 'string') {
      patch.youtubeBroadcastTitle = body.youtubeBroadcastTitle.trim().slice(0, 120) || null;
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

  // YouTube Data API v3 Proxy (uses client-provided Google OAuth Bearer token)
  app.get('/api/youtube/broadcasts', async (req, res) => {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'Sign in with Google to access your YouTube broadcasts.' });
      return;
    }

    try {
      const ytUrl =
        'https://www.googleapis.com/youtube/v3/liveBroadcasts?part=id,snippet,status&mine=true&maxResults=25';
      const ytRes = await fetch(ytUrl, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const bodyText = await ytRes.text();
      if (!ytRes.ok) {
        res.status(ytRes.status).json({ error: formatYoutubeApiError(ytRes.status, bodyText) });
        return;
      }

      const data = JSON.parse(bodyText) as {
        items?: Array<{
          id?: string;
          snippet?: {
            title?: string;
            scheduledStartTime?: string;
            thumbnails?: { medium?: { url?: string }; default?: { url?: string } };
          };
          status?: { lifeCycleStatus?: string };
        }>;
      };

      const orderRank: Record<string, number> = {
        live: 0,
        testing: 1,
        ready: 2,
        liveStarting: 3,
        created: 4,
        complete: 5,
        revoked: 6,
      };

      const broadcasts = (data.items ?? [])
        .filter((item) => Boolean(item.id))
        .map((item) => ({
          id: item.id!,
          title: item.snippet?.title || 'Untitled YouTube Broadcast',
          lifeCycleStatus: item.status?.lifeCycleStatus || 'unknown',
          scheduledStartTime: item.snippet?.scheduledStartTime ?? null,
          thumbnailUrl:
            item.snippet?.thumbnails?.medium?.url ||
            item.snippet?.thumbnails?.default?.url ||
            null,
        }))
        .sort(
          (a, b) =>
            (orderRank[a.lifeCycleStatus] ?? 99) - (orderRank[b.lifeCycleStatus] ?? 99),
        );

      res.json({ broadcasts });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to reach YouTube Data API.',
      });
    }
  });

  app.post('/api/streams/:id/youtube-thumbnail', async (req, res) => {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'Sign in with Google before pushing a thumbnail to YouTube.' });
      return;
    }

    const stream = store.getStreamById(req.params.id);
    if (!stream) {
      res.status(404).json({ error: 'Stream not found.' });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawBroadcast =
      typeof body.broadcastId === 'string' && body.broadcastId.trim()
        ? body.broadcastId.trim()
        : stream.youtubeBroadcastId || '';

    const broadcastId = extractYoutubeVideoId(rawBroadcast);
    if (!broadcastId) {
      res.status(400).json({
        error: 'Select a YouTube Live broadcast or enter a valid YouTube Video/Broadcast ID.',
      });
      return;
    }

    const video = stream.videoId ? store.getVideoById(stream.videoId) : undefined;
    const filename = stream.thumbnailFilename || video?.thumbnailFilename;
    if (!filename) {
      res.status(400).json({
        error: 'No thumbnail configured yet. Upload a thumbnail image or select a video first.',
      });
      return;
    }

    let thumbPath: string;
    try {
      thumbPath = resolveSafeThumbnailPath(filename);
    } catch {
      res.status(400).json({ error: 'Invalid thumbnail path.' });
      return;
    }

    if (!fs.existsSync(thumbPath)) {
      res.status(404).json({ error: 'Thumbnail file missing on disk.' });
      return;
    }

    try {
      const prepared = await prepareYoutubeThumbnailBuffer(thumbPath);
      const uploadUrl = `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(
        broadcastId,
      )}&uploadType=media`;

      const ytRes = await fetch(uploadUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': prepared.mimeType,
          'Content-Length': String(prepared.buffer.length),
        },
        body: new Uint8Array(prepared.buffer),
      });

      const responseText = await ytRes.text();
      if (!ytRes.ok) {
        res
          .status(ytRes.status)
          .json({ error: formatYoutubeApiError(ytRes.status, responseText) });
        return;
      }

      const broadcastTitle =
        typeof body.broadcastTitle === 'string' && body.broadcastTitle.trim()
          ? body.broadcastTitle.trim().slice(0, 120)
          : stream.youtubeBroadcastTitle ?? null;

      const updated = store.updateStream(stream.id, {
        youtubeBroadcastId: broadcastId,
        youtubeBroadcastTitle: broadcastTitle,
        youtubeThumbSyncedAt: new Date().toISOString(),
      })!;

      const pub = store.toPublicStream(updated);
      broadcastWs({ type: 'stream:updated', payload: pub });
      res.json({ stream: pub });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to push thumbnail to YouTube.',
      });
    }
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

  // Mount Vite only when explicitly running in dev mode (`tsx server.ts` / `npm run dev`).
  // In production or deployed `node server.ts`, always serve the compiled `dist/` bundle.
  const distDir = path.resolve(process.cwd(), 'dist');
  const distIndex = path.resolve(distDir, 'index.html');
  const isDevRuntime =
    process.env.NODE_ENV !== 'production' &&
    (process.env.npm_lifecycle_event === 'dev' ||
      process.argv.some((arg) => arg.includes('tsx')) ||
      !fs.existsSync(distIndex));

  let viteReadyPromise: Promise<void> | null = null;
  if (isDevRuntime) {
    let viteMiddleware: ((req: Request, res: Response, next: NextFunction) => void) | null = null;
    viteReadyPromise = (async () => {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      viteMiddleware = vite.middlewares;
    })();
    app.use((req, res, next) => {
      if (viteMiddleware) {
        viteMiddleware(req, res, next);
        return;
      }
      void viteReadyPromise!
        .then(() => {
          if (viteMiddleware) viteMiddleware(req, res, next);
          else next();
        })
        .catch(next);
    });
  } else {
    app.use(
      '/assets',
      express.static(path.resolve(distDir, 'assets'), {
        maxAge: '7d',
        immutable: true,
        index: false,
      }),
    );
    app.use(express.static(distDir, { maxAge: '1h', index: false }));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/') || req.path.startsWith('/assets/')) {
        res.status(404).end();
        return;
      }
      if (!fs.existsSync(distIndex)) {
        res.status(500).send('Application build missing. Run npm run build.');
        return;
      }
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(distIndex);
    });
  }

  const extraServers: http.Server[] = [];

  server.listen(PORT, '0.0.0.0', () => {
    console.log(
      `LoopCast Studio server running on http://0.0.0.0:${PORT} (${isDevRuntime ? 'dev' : 'production'})`,
    );

    // On Fly.io, the web deployer sometimes routes internal_port=8080 even when PORT=3000 (or vice versa).
    // Bind the alternate port cleanly so health checks never time out due to port mismatch.
    if (!isDevRuntime && (process.env.FLY_APP_NAME || process.env.FLY_MACHINE_ID)) {
      const altPort = PORT === 8080 ? 3000 : 8080;
      const altServer = http.createServer(app);
      altServer.keepAliveTimeout = 65_000;
      altServer.headersTimeout = 66_000;
      altServer.requestTimeout = 0;
      attachWsUpgrade(altServer);
      altServer.on('error', () => {
        // Ignore if port is already bound
      });
      altServer.listen(altPort, '0.0.0.0', () => {
        console.log(`LoopCast Studio Fly.io proxy listener also active on :${altPort}`);
      });
      extraServers.push(altServer);
    }

    void refreshSystemBinaries().then(() => {
      broadcastWs({ type: 'system:updated', payload: buildSystemInfo() });
    });

    // Clean up any stale temporary upload files left from prior restarts
    try {
      for (const entry of fs.readdirSync(VIDEOS_DIR)) {
        if (entry.startsWith('.tmp_') || entry.startsWith('.meta_')) {
          fs.unlink(path.join(VIDEOS_DIR, entry), () => {});
        }
      }
    } catch {
      // ignore
    }

    // Resume any active 24/7 streams immediately without blocking HTTP/Vite boot
    void streamManager.bootstrapRecovery().then(() => {
      streamManager.startSupervisor();
    });

    // Backfill thumbnails asynchronously in the background
    void (async () => {
      let updatedAny = false;
      for (const v of store.getVideos()) {
        const hasFile =
          v.thumbnailFilename && fs.existsSync(resolveSafeThumbnailPath(v.thumbnailFilename));
        if (!hasFile) {
          try {
            await generateAndAttachVideoThumbnail(v);
            updatedAny = true;
          } catch {
            // ignore if video is missing
          }
        }
      }
      if (updatedAny) {
        broadcastWs({ type: 'videos:updated', payload: store.getVideos() });
      }
    })();
  });

  const handleShutdown = () => {
    clearInterval(wsHeartbeatTimer);
    clearInterval(cloudKeepaliveTimer);
    for (const stopExisting of Array.from(activePreviewStops)) {
      stopExisting();
    }
    streamManager.shutdownForServerRestart();
    for (const extra of extraServers) {
      extra.close();
    }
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
