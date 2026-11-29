import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  DEFAULT_YOUTUBE_RTMP_URL,
  MAX_STORAGE_MB,
  MAX_UPLOAD_MB,
  STORE_FILE,
  ensureDirectories,
} from './config.ts';
import { resolveSafeVideoPath } from './validation.ts';
import type {
  PlatformSettings,
  StreamConfigPublic,
  StreamSessionRecord,
  StreamStatus,
  StreamTelemetry,
  VerticalFitMode,
  VideoAsset,
  VideoQualityPreset,
} from '../src/types/streaming.ts';

export interface StoredStreamRecord {
  id: string;
  title: string;
  rtmpUrl: string;
  encryptedStreamKey: string | null;
  maskedStreamKey: string;
  destinationFingerprint: string | null;
  videoId: string | null;
  loop: boolean;
  quality: VideoQualityPreset;
  verticalFitMode: VerticalFitMode;
  fps: 30 | 60;
  autoReconnect: boolean;
  status: StreamStatus;
  desiredState: 'running' | 'stopped';
  lastError: string | null;
  startedAt: string | null;
  lastLiveAt: string | null;
  reconnectCount: number;
  pid: number | null;
  playbackPositionSec: number;
  mediaTimelineSec: number;
  thumbnailFilename?: string | null;
  thumbnailUpdatedAt?: string | null;
  youtubeBroadcastId?: string | null;
  youtubeBroadcastTitle?: string | null;
  youtubeThumbSyncedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

interface PersistedStore {
  videos: VideoAsset[];
  streams: StoredStreamRecord[];
  history: StreamSessionRecord[];
  settings: PlatformSettings;
}

const DEFAULT_SETTINGS: PlatformSettings = {
  defaultRtmpUrl: DEFAULT_YOUTUBE_RTMP_URL,
  autoReconnectDefault: true,
  maxReconnectAttempts: 0, // 0 = unlimited 24/7 reconnection
  reconnectBaseDelaySec: 4,
  maxUploadMb: MAX_UPLOAD_MB,
  maxStorageMb: MAX_STORAGE_MB,
};

function createInitialStore(): PersistedStore {
  const now = new Date().toISOString();
  return {
    videos: [],
    streams: [
      {
        id: `stream_${crypto.randomUUID().slice(0, 8)}`,
        title: 'Primary 24/7 Channel',
        rtmpUrl: DEFAULT_YOUTUBE_RTMP_URL,
        encryptedStreamKey: null,
        maskedStreamKey: '',
        destinationFingerprint: null,
        videoId: null,
        loop: true,
        quality: '1080p',
        verticalFitMode: 'blur',
        fps: 30,
        autoReconnect: true,
        status: 'OFFLINE',
        desiredState: 'stopped',
        lastError: null,
        startedAt: null,
        lastLiveAt: null,
        reconnectCount: 0,
        pid: null,
        playbackPositionSec: 0,
        mediaTimelineSec: 0,
        createdAt: now,
        updatedAt: now,
      },
    ],
    history: [],
    settings: { ...DEFAULT_SETTINGS },
  };
}

class StoreManager {
  private data: PersistedStore;
  private liveTelemetry = new Map<string, StreamTelemetry>();
  private asyncPersistInFlight = false;
  private asyncPersistQueued = false;

  constructor() {
    ensureDirectories();
    this.data = this.load();
  }

  private load(): PersistedStore {
    if (!fs.existsSync(STORE_FILE)) {
      const initial = createInitialStore();
      this.persist(initial);
      return initial;
    }

    try {
      const raw = fs.readFileSync(STORE_FILE, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedStore>;
      return {
        videos: Array.isArray(parsed.videos) ? parsed.videos : [],
        streams: Array.isArray(parsed.streams) && parsed.streams.length > 0
          ? parsed.streams.map((s) => ({
              ...s,
              quality:
                s.quality === '2160p' ||
                s.quality === '1440p' ||
                s.quality === '1080p' ||
                s.quality === '720p' ||
                s.quality === '480p'
                  ? s.quality
                  : '1080p',
              verticalFitMode:
                s.verticalFitMode === 'blur' ||
                s.verticalFitMode === 'crop' ||
                s.verticalFitMode === 'stretch'
                  ? s.verticalFitMode
                  : 'blur',
              playbackPositionSec:
                typeof s.playbackPositionSec === 'number' &&
                Number.isFinite(s.playbackPositionSec) &&
                s.playbackPositionSec >= 0
                  ? s.playbackPositionSec
                  : 0,
              mediaTimelineSec:
                typeof s.mediaTimelineSec === 'number' &&
                Number.isFinite(s.mediaTimelineSec) &&
                s.mediaTimelineSec >= 0
                  ? s.mediaTimelineSec
                  : 0,
            }))
          : createInitialStore().streams,
        history: Array.isArray(parsed.history) ? parsed.history : [],
        settings: {
          ...DEFAULT_SETTINGS,
          ...(parsed.settings ?? {}),
          defaultRtmpUrl:
            !parsed.settings?.defaultRtmpUrl ||
            parsed.settings.defaultRtmpUrl === 'rtmp://a.rtmp.youtube.com/live2'
              ? DEFAULT_YOUTUBE_RTMP_URL
              : parsed.settings.defaultRtmpUrl,
          maxUploadMb: MAX_UPLOAD_MB,
          maxStorageMb: MAX_STORAGE_MB,
        },
      };
    } catch {
      const fallback = createInitialStore();
      this.persist(fallback);
      return fallback;
    }
  }

  private persist(target: PersistedStore = this.data): void {
    ensureDirectories();
    const tmpPath = `${STORE_FILE}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(target, null, 2), 'utf8');
    fs.renameSync(tmpPath, STORE_FILE);
  }

  private scheduleAsyncPersist(): void {
    if (this.asyncPersistInFlight) {
      this.asyncPersistQueued = true;
      return;
    }
    this.asyncPersistInFlight = true;
    void (async () => {
      try {
        do {
          this.asyncPersistQueued = false;
          ensureDirectories();
          const tmpPath = `${STORE_FILE}.async.tmp`;
          const serialized = JSON.stringify(this.data, null, 2);
          await fs.promises.writeFile(tmpPath, serialized, 'utf8');
          await fs.promises.rename(tmpPath, STORE_FILE);
        } while (this.asyncPersistQueued);
      } catch {
        // Ignore transient async write error; next flush retries cleanly
      } finally {
        this.asyncPersistInFlight = false;
      }
    })();
  }

  public flushSync(): void {
    this.persist();
  }

  public toPublicStream(record: StoredStreamRecord): StreamConfigPublic {
    return {
      id: record.id,
      title: record.title,
      rtmpUrl: record.rtmpUrl,
      hasStreamKey: Boolean(record.encryptedStreamKey),
      maskedStreamKey: record.maskedStreamKey,
      videoId: record.videoId,
      loop: record.loop,
      quality: record.quality,
      verticalFitMode: record.verticalFitMode ?? 'blur',
      fps: record.fps,
      autoReconnect: record.autoReconnect,
      status: record.status,
      desiredState: record.desiredState,
      lastError: record.lastError,
      startedAt: record.startedAt,
      lastLiveAt: record.lastLiveAt,
      reconnectCount: record.reconnectCount,
      pid: record.pid,
      playbackPositionSec: record.playbackPositionSec ?? 0,
      mediaTimelineSec: record.mediaTimelineSec ?? 0,
      telemetry: this.liveTelemetry.get(record.id) ?? null,
      thumbnailFilename: record.thumbnailFilename ?? null,
      thumbnailUpdatedAt: record.thumbnailUpdatedAt ?? null,
      youtubeBroadcastId: record.youtubeBroadcastId ?? null,
      youtubeBroadcastTitle: record.youtubeBroadcastTitle ?? null,
      youtubeThumbSyncedAt: record.youtubeThumbSyncedAt ?? null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  public setTelemetry(streamId: string, telemetry: StreamTelemetry | null): void {
    if (telemetry) {
      this.liveTelemetry.set(streamId, telemetry);
    } else {
      this.liveTelemetry.delete(streamId);
    }
  }

  // Videos
  public getVideos(): VideoAsset[] {
    return [...this.data.videos].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  }

  public getVideoById(id: string): VideoAsset | undefined {
    return this.data.videos.find((v) => v.id === id);
  }

  public addVideo(video: VideoAsset): VideoAsset {
    this.data.videos.unshift(video);
    this.persist();
    return video;
  }

  public updateVideo(id: string, patch: Partial<VideoAsset>): VideoAsset | undefined {
    const video = this.getVideoById(id);
    if (!video) return undefined;
    Object.assign(video, patch);
    this.persist();
    return video;
  }

  public deleteVideo(id: string): VideoAsset | undefined {
    const idx = this.data.videos.findIndex((v) => v.id === id);
    if (idx === -1) return undefined;
    const [removed] = this.data.videos.splice(idx, 1);
    for (const stream of this.data.streams) {
      if (stream.videoId === id) {
        stream.videoId = null;
        stream.updatedAt = new Date().toISOString();
      }
    }
    this.persist();
    return removed;
  }

  public getStorageUsedBytes(): number {
    return this.data.videos.reduce((sum, v) => {
      try {
        if (fs.existsSync(resolveSafeVideoPath(v.storedFilename))) {
          return sum + (v.sizeBytes || 0);
        }
      } catch {
        // ignore invalid paths
      }
      return sum;
    }, 0);
  }

  // Streams
  public getStoredStreams(): StoredStreamRecord[] {
    return this.data.streams;
  }

  public getPublicStreams(): StreamConfigPublic[] {
    return this.data.streams.map((s) => this.toPublicStream(s));
  }

  public getStreamById(id: string): StoredStreamRecord | undefined {
    return this.data.streams.find((s) => s.id === id);
  }

  public createStream(input: Omit<StoredStreamRecord, 'id' | 'createdAt' | 'updatedAt'>): StoredStreamRecord {
    const now = new Date().toISOString();
    const record: StoredStreamRecord = {
      ...input,
      id: `stream_${crypto.randomUUID().slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    };
    this.data.streams.push(record);
    this.persist();
    return record;
  }

  public updateStream(id: string, patch: Partial<StoredStreamRecord>): StoredStreamRecord | undefined {
    const stream = this.getStreamById(id);
    if (!stream) return undefined;
    Object.assign(stream, patch, { updatedAt: new Date().toISOString() });
    this.persist();
    return stream;
  }

  public updateStreamPlaybackState(
    id: string,
    playbackPositionSec: number,
    mediaTimelineSec: number,
    persistToDisk = false,
  ): void {
    const stream = this.getStreamById(id);
    if (!stream) return;
    stream.playbackPositionSec = Math.round(Math.max(0, playbackPositionSec) * 100) / 100;
    stream.mediaTimelineSec = Math.round(Math.max(0, mediaTimelineSec) * 100) / 100;
    if (persistToDisk) {
      stream.updatedAt = new Date().toISOString();
      this.scheduleAsyncPersist();
    }
  }

  public deleteStream(id: string): boolean {
    const idx = this.data.streams.findIndex((s) => s.id === id);
    if (idx === -1) return false;
    this.data.streams.splice(idx, 1);
    this.liveTelemetry.delete(id);
    this.persist();
    return true;
  }

  // History
  public getHistory(): StreamSessionRecord[] {
    return [...this.data.history].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  public addHistorySession(session: StreamSessionRecord): void {
    this.data.history.unshift(session);
    if (this.data.history.length > 250) {
      this.data.history = this.data.history.slice(0, 250);
    }
    this.persist();
  }

  public updateHistorySession(id: string, patch: Partial<StreamSessionRecord>): void {
    const session = this.data.history.find((h) => h.id === id);
    if (!session) return;
    Object.assign(session, patch);
    this.persist();
  }

  // Settings
  public getSettings(): PlatformSettings {
    return { ...this.data.settings };
  }

  public updateSettings(patch: Partial<PlatformSettings>): PlatformSettings {
    this.data.settings = {
      ...this.data.settings,
      ...patch,
      maxUploadMb: MAX_UPLOAD_MB,
      maxStorageMb: MAX_STORAGE_MB,
    };
    this.persist();
    return this.getSettings();
  }
}

export const store = new StoreManager();
