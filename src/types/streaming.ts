export type StreamStatus = 'OFFLINE' | 'CONNECTING' | 'LIVE' | 'RECONNECTING' | 'ERROR';

export type VideoQualityPreset = '2160p' | '1440p' | '1080p' | '720p' | '480p';

export type VerticalFitMode = 'blur' | 'crop' | 'stretch';

export interface VideoAsset {
  id: string;
  originalName: string;
  storedFilename: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  videoCodec: string;
  audioCodec: string | null;
  hasAudio: boolean;
  bitrateKbps: number;
  videoDurationSec?: number;
  audioDurationSec?: number | null;
  isVfr?: boolean;
  keyframeIntervalSec?: number | null;
  hasDisplayRotation?: boolean;
  thumbnailFilename?: string | null;
  thumbnailUpdatedAt?: string | null;
  uploadedAt: string;
}

export interface StreamTelemetry {
  frame: number;
  fps: number;
  bitrateKbps: number;
  speed: string;
  encodedTimeSec: number;
  sizeKb: number;
  updatedAt: string;
  playbackPositionSec?: number;
  mediaTimelineSec?: number;
  loopCount?: number;
  pipelineStage?: 'live' | 'reconnecting' | 'producer-only' | 'starting';
  inputFps?: number;
  droppedFrames?: number;
  duplicatedFrames?: number;
  discontinuities?: number;
}

export interface StreamLogEntry {
  id: string;
  streamId: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface StreamConfigPublic {
  id: string;
  title: string;
  rtmpUrl: string;
  hasStreamKey: boolean;
  maskedStreamKey: string;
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
  telemetry: StreamTelemetry | null;
  thumbnailFilename?: string | null;
  thumbnailUpdatedAt?: string | null;
  youtubeBroadcastId?: string | null;
  youtubeBroadcastTitle?: string | null;
  youtubeThumbSyncedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface YouTubeBroadcastItem {
  id: string;
  title: string;
  lifeCycleStatus: string;
  scheduledStartTime?: string | null;
  thumbnailUrl?: string | null;
}

export interface StreamSessionRecord {
  id: string;
  streamId: string;
  streamTitle: string;
  videoId: string | null;
  videoName: string;
  rtmpUrl: string;
  quality: VideoQualityPreset;
  loop: boolean;
  startedAt: string;
  endedAt: string | null;
  durationSec: number;
  reconnects: number;
  finalStatus: 'CONNECTING' | 'LIVE' | 'COMPLETED' | 'STOPPED' | 'ERROR';
  stopReason: string;
}

export interface PlatformSettings {
  defaultRtmpUrl: string;
  autoReconnectDefault: boolean;
  maxReconnectAttempts: number; // 0 = unlimited 24/7 retries
  reconnectBaseDelaySec: number;
  maxUploadMb: number;
  maxStorageMb: number;
}

export interface SystemInfo {
  ffmpegAvailable: boolean;
  ffmpegVersion: string;
  ffprobeAvailable: boolean;
  nodeVersion: string;
  serverStartedAt: string;
  uptimeSec: number;
  activeWorkersCount: number;
  encryptionMode: 'env-secret' | 'local-master-key';
  storageUsedBytes: number;
  storageLimitBytes: number;
  maxUploadBytes: number;
  videoCount: number;
  cpuCount?: number;
  isEphemeralPreview?: boolean;
  hostingEnvironment?: string;
}

export type WsServerEvent =
  | {
      type: 'init';
      payload: {
        streams: StreamConfigPublic[];
        videos: VideoAsset[];
        history: StreamSessionRecord[];
        settings: PlatformSettings;
        logsByStream: Record<string, StreamLogEntry[]>;
        system: SystemInfo;
      };
    }
  | { type: 'stream:updated'; payload: StreamConfigPublic }
  | { type: 'stream:deleted'; payload: { id: string } }
  | { type: 'stream:telemetry'; payload: { streamId: string; telemetry: StreamTelemetry } }
  | { type: 'stream:log'; payload: StreamLogEntry }
  | { type: 'videos:updated'; payload: VideoAsset[] }
  | { type: 'history:updated'; payload: StreamSessionRecord[] }
  | { type: 'settings:updated'; payload: PlatformSettings }
  | { type: 'system:updated'; payload: SystemInfo };
