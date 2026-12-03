import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  PlatformSettings,
  StreamConfigPublic,
  StreamLogEntry,
  StreamSessionRecord,
  SystemInfo,
  VerticalFitMode,
  VideoAsset,
  VideoQualityPreset,
  WsServerEvent,
  YouTubeBroadcastItem,
} from '../types/streaming';

import { apiUrl, getBackendBaseUrl, setBackendBaseUrl, wsUrl } from '../utils/backendUrl';

export type WsConnectionState = 'connecting' | 'connected' | 'disconnected';

export interface StreamConfigPatch {
  title?: string;
  rtmpUrl?: string;
  streamKey?: string;
  clearStreamKey?: boolean;
  videoId?: string | null;
  loop?: boolean;
  quality?: VideoQualityPreset;
  verticalFitMode?: VerticalFitMode;
  fps?: 30 | 60;
  autoReconnect?: boolean;
  youtubeBroadcastId?: string | null;
  youtubeBroadcastTitle?: string | null;
}

export interface CreateStreamPayload {
  title: string;
  rtmpUrl: string;
  streamKey?: string;
  videoId?: string | null;
  loop: boolean;
  quality: VideoQualityPreset;
  verticalFitMode: VerticalFitMode;
  fps: 30 | 60;
  autoReconnect: boolean;
}

class StaticHostBackendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaticHostBackendError';
  }
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(apiUrl(path), {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html') || response.status === 404) {
    throw new StaticHostBackendError(
      'Backend streaming API not found on this domain. Static hosts like Netlify cannot run the Node.js + FFmpeg streaming engine.',
    );
  }
  const data = (await response.json().catch(() => ({}))) as { error?: string } & T;
  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

export interface UploadProgressDetail {
  percent: number;
  uploadedBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  phase: 'uploading' | 'processing';
}

const WORKSPACE_CACHE_KEY = 'loopcast_workspace_cache_v1';

interface WorkspaceCacheSnapshot {
  streams: StreamConfigPublic[];
  videos: VideoAsset[];
  history: StreamSessionRecord[];
  settings: PlatformSettings | null;
  system: SystemInfo | null;
  savedAt: string;
}

function readWorkspaceCache(): WorkspaceCacheSnapshot | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(WORKSPACE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WorkspaceCacheSnapshot>;
    if (!Array.isArray(parsed.streams) || parsed.streams.length === 0) return null;
    return {
      streams: parsed.streams.map((s) => ({
        ...s,
        telemetry: null,
        pid: null,
        status: 'OFFLINE',
      })),
      videos: Array.isArray(parsed.videos) ? parsed.videos : [],
      history: Array.isArray(parsed.history) ? parsed.history : [],
      settings: parsed.settings ?? null,
      system: parsed.system ?? null,
      savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function writeWorkspaceCache(snapshot: {
  streams: StreamConfigPublic[];
  videos: VideoAsset[];
  history: StreamSessionRecord[];
  settings: PlatformSettings | null;
  system: SystemInfo | null;
}): void {
  if (typeof window === 'undefined' || snapshot.streams.length === 0) return;
  try {
    const compact: WorkspaceCacheSnapshot = {
      streams: snapshot.streams.map((s) => ({ ...s, telemetry: null })),
      videos: snapshot.videos,
      history: snapshot.history.slice(0, 60),
      settings: snapshot.settings,
      system: snapshot.system,
      savedAt: new Date().toISOString(),
    };
    window.localStorage.setItem(WORKSPACE_CACHE_KEY, JSON.stringify(compact));
  } catch {
    // ignore storage quota errors
  }
}

function isFreshFactoryStore(data: {
  streams: StreamConfigPublic[];
  videos: VideoAsset[];
  history: StreamSessionRecord[];
}): boolean {
  if (data.videos.length > 0 || data.history.length > 0 || data.streams.length !== 1) {
    return false;
  }
  const s = data.streams[0];
  return (
    s.title === 'Primary 24/7 Channel' &&
    !s.hasStreamKey &&
    s.videoId === null &&
    s.rtmpUrl === 'rtmps://a.rtmps.youtube.com/live2' &&
    s.loop === true &&
    s.quality === '1080p' &&
    (s.verticalFitMode ?? 'blur') === 'blur' &&
    s.fps === 30 &&
    !s.youtubeBroadcastId
  );
}

function hasCustomizedBackup(cached: WorkspaceCacheSnapshot | null): boolean {
  if (!cached || cached.streams.length === 0) return false;
  if (cached.streams.length > 1) return true;
  const s = cached.streams[0];
  if (
    s.title !== 'Primary 24/7 Channel' ||
    s.rtmpUrl !== 'rtmps://a.rtmps.youtube.com/live2' ||
    s.loop !== true ||
    s.quality !== '1080p' ||
    (s.verticalFitMode ?? 'blur') !== 'blur' ||
    s.fps !== 30 ||
    s.autoReconnect !== true ||
    Boolean(s.youtubeBroadcastId)
  ) {
    return true;
  }
  if (
    cached.settings &&
    (cached.settings.defaultRtmpUrl !== 'rtmps://a.rtmps.youtube.com/live2' ||
      cached.settings.autoReconnectDefault !== true ||
      cached.settings.maxReconnectAttempts !== 0 ||
      cached.settings.reconnectBaseDelaySec !== 4)
  ) {
    return true;
  }
  return false;
}

export function useStreamSocket() {
  const initialCacheRef = useRef<WorkspaceCacheSnapshot | null | undefined>(undefined);
  if (initialCacheRef.current === undefined) {
    initialCacheRef.current = readWorkspaceCache();
  }
  const initialCache = initialCacheRef.current;

  const [wsState, setWsState] = useState<WsConnectionState>('connecting');
  const [isLoaded, setIsLoaded] = useState(() => Boolean(initialCache));
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [isStaticHostDetected, setIsStaticHostDetected] = useState(false);
  const [backendUrl, setBackendUrlState] = useState<string>(() => getBackendBaseUrl());
  const [streams, setStreams] = useState<StreamConfigPublic[]>(() => initialCache?.streams ?? []);
  const [videos, setVideos] = useState<VideoAsset[]>(() => initialCache?.videos ?? []);
  const [history, setHistory] = useState<StreamSessionRecord[]>(() => initialCache?.history ?? []);
  const [settings, setSettings] = useState<PlatformSettings | null>(() => initialCache?.settings ?? null);
  const [logsByStream, setLogsByStream] = useState<Record<string, StreamLogEntry[]>>({});
  const [system, setSystem] = useState<SystemInfo | null>(() => initialCache?.system ?? null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const hasActiveStreamRef = useRef(false);
  const didAttemptRecoveryRef = useRef(false);

  useEffect(() => {
    hasActiveStreamRef.current = streams.some(
      (s) =>
        s.desiredState === 'running' ||
        s.status === 'LIVE' ||
        s.status === 'CONNECTING' ||
        s.status === 'RECONNECTING',
    );
  }, [streams]);

  useEffect(() => {
    if (!isLoaded || streams.length === 0) return;
    writeWorkspaceCache({ streams, videos, history, settings, system });
  }, [isLoaded, streams, videos, history, settings, system]);

  const fetchInitialSnapshot = useCallback(async (attempt = 0) => {
    try {
      let bootstrap = await apiJson<{
        streams: StreamConfigPublic[];
        videos: VideoAsset[];
        history: StreamSessionRecord[];
        settings: PlatformSettings;
        logsByStream: Record<string, StreamLogEntry[]>;
        system: SystemInfo;
      }>('/api/bootstrap');
      if (!mountedRef.current) return;

      // If container restarted cleanly to a blank factory store, restore prior channel settings from browser backup
      const cached = readWorkspaceCache();
      if (
        !didAttemptRecoveryRef.current &&
        isFreshFactoryStore(bootstrap) &&
        hasCustomizedBackup(cached) &&
        cached
      ) {
        didAttemptRecoveryRef.current = true;
        try {
          if (cached.settings) {
            const updatedSettings = await apiJson<{ settings: PlatformSettings }>('/api/settings', {
              method: 'PATCH',
              body: JSON.stringify({
                defaultRtmpUrl: cached.settings.defaultRtmpUrl,
                autoReconnectDefault: cached.settings.autoReconnectDefault,
                maxReconnectAttempts: cached.settings.maxReconnectAttempts,
                reconnectBaseDelaySec: cached.settings.reconnectBaseDelaySec,
              }),
            });
            bootstrap.settings = updatedSettings.settings;
          }

          const firstServerStream = bootstrap.streams[0];
          const firstCached = cached.streams[0];
          const restoredStreams: StreamConfigPublic[] = [];

          if (firstServerStream && firstCached) {
            const patched = await apiJson<{ stream: StreamConfigPublic }>(
              `/api/streams/${firstServerStream.id}`,
              {
                method: 'PATCH',
                body: JSON.stringify({
                  title: firstCached.title,
                  rtmpUrl: firstCached.rtmpUrl,
                  loop: firstCached.loop,
                  quality: firstCached.quality,
                  verticalFitMode: firstCached.verticalFitMode ?? 'blur',
                  fps: firstCached.fps,
                  autoReconnect: firstCached.autoReconnect,
                  ...(firstCached.youtubeBroadcastId
                    ? {
                        youtubeBroadcastId: firstCached.youtubeBroadcastId,
                        youtubeBroadcastTitle: firstCached.youtubeBroadcastTitle ?? null,
                      }
                    : {}),
                }),
              },
            );
            restoredStreams.push(patched.stream);
          }

          for (let i = 1; i < cached.streams.length; i++) {
            const item = cached.streams[i];
            const created = await apiJson<{ stream: StreamConfigPublic }>('/api/streams', {
              method: 'POST',
              body: JSON.stringify({
                title: item.title,
                rtmpUrl: item.rtmpUrl,
                loop: item.loop,
                quality: item.quality,
                verticalFitMode: item.verticalFitMode ?? 'blur',
                fps: item.fps,
                autoReconnect: item.autoReconnect,
              }),
            });
            restoredStreams.push(created.stream);
          }

          if (restoredStreams.length > 0) {
            bootstrap = {
              ...bootstrap,
              streams: restoredStreams,
            };
          }
        } catch {
          // Best-effort restore; keep server snapshot
        }
      }

      if (!mountedRef.current) return;
      setConnectionError(null);
      setIsStaticHostDetected(false);
      setStreams(bootstrap.streams);
      setVideos(bootstrap.videos);
      setHistory(bootstrap.history);
      setSettings(bootstrap.settings);
      setLogsByStream((prev) =>
        Object.keys(prev).length > 0 ? prev : bootstrap.logsByStream,
      );
      setSystem(bootstrap.system);
      setIsLoaded(true);
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof StaticHostBackendError) {
        setIsStaticHostDetected(true);
        setConnectionError(err.message);
        setIsLoaded(false);
        return;
      }
      if (attempt < 4) {
        const delayMs = Math.min(1500, 300 * (attempt + 1));
        window.setTimeout(() => {
          void fetchInitialSnapshot(attempt + 1);
        }, delayMs);
      } else {
        setConnectionError(
          err instanceof Error
            ? err.message
            : 'Unable to reach the LoopCast streaming backend server.',
        );
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void fetchInitialSnapshot();

    const connect = () => {
      if (!mountedRef.current) return;
      const existing = wsRef.current;
      if (
        existing &&
        (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING)
      ) {
        return;
      }
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      setWsState('connecting');
      const socket = new WebSocket(wsUrl());
      wsRef.current = socket;

      socket.onopen = () => {
        if (!mountedRef.current) return;
        setWsState('connected');
        setConnectionError(null);
        setIsStaticHostDetected(false);
      };

      socket.onmessage = (event) => {
        if (!mountedRef.current) return;
        let parsed: WsServerEvent;
        try {
          parsed = JSON.parse(event.data as string) as WsServerEvent;
        } catch {
          return;
        }

        switch (parsed.type) {
          case 'init': {
            setStreams(parsed.payload.streams);
            setVideos(parsed.payload.videos);
            setHistory(parsed.payload.history);
            setSettings(parsed.payload.settings);
            setLogsByStream(parsed.payload.logsByStream);
            setSystem(parsed.payload.system);
            setIsLoaded(true);
            break;
          }
          case 'stream:updated': {
            const updated = parsed.payload;
            setStreams((prev) => {
              const exists = prev.some((s) => s.id === updated.id);
              if (!exists) return [...prev, updated];
              return prev.map((s) => (s.id === updated.id ? updated : s));
            });
            break;
          }
          case 'stream:deleted': {
            const deletedId = parsed.payload.id;
            setStreams((prev) => prev.filter((s) => s.id !== deletedId));
            break;
          }
          case 'stream:telemetry': {
            const { streamId, telemetry } = parsed.payload;
            setStreams((prev) =>
              prev.map((s) => (s.id === streamId ? { ...s, telemetry } : s)),
            );
            break;
          }
          case 'stream:log': {
            const entry = parsed.payload;
            setLogsByStream((prev) => {
              const current = prev[entry.streamId] ?? [];
              if (current.some((item) => item.id === entry.id)) return prev;
              const next = [...current, entry];
              if (next.length > 180) {
                next.splice(0, next.length - 180);
              }
              return { ...prev, [entry.streamId]: next };
            });
            break;
          }
          case 'videos:updated': {
            setVideos(parsed.payload);
            break;
          }
          case 'history:updated': {
            setHistory(parsed.payload);
            break;
          }
          case 'settings:updated': {
            setSettings(parsed.payload);
            break;
          }
          case 'system:updated': {
            setSystem(parsed.payload);
            break;
          }
        }
      };

      socket.onclose = () => {
        if (wsRef.current === socket) {
          wsRef.current = null;
        }
        if (!mountedRef.current) return;
        setWsState('disconnected');
        reconnectTimerRef.current = window.setTimeout(() => {
          reconnectTimerRef.current = null;
          connect();
        }, 2500);
      };

      socket.onerror = () => {
        socket.close();
      };
    };

    connect();

    const handleResumeSync = () => {
      if (!mountedRef.current) return;
      if (document.visibilityState === 'hidden') return;
      const state = wsRef.current?.readyState;
      if (state !== WebSocket.OPEN && state !== WebSocket.CONNECTING) {
        connect();
      }
      void fetchInitialSnapshot();
    };

    document.addEventListener('visibilitychange', handleResumeSync);
    window.addEventListener('online', handleResumeSync);

    // Keep Cloud Run ingress warm past the 60-minute WebSocket ceiling while broadcasting
    const keepaliveTimer = window.setInterval(() => {
      if (!mountedRef.current || !hasActiveStreamRef.current) return;
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        try {
          wsRef.current.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
        } catch {
          // ignore
        }
      }
      void fetch(apiUrl('/api/health?keepalive=client'), {
        cache: 'no-store',
        keepalive: true,
      }).catch(() => {});
    }, 45_000);

    return () => {
      mountedRef.current = false;
      document.removeEventListener('visibilitychange', handleResumeSync);
      window.removeEventListener('online', handleResumeSync);
      window.clearInterval(keepaliveTimer);
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
      }
      wsRef.current?.close();
    };
  }, [fetchInitialSnapshot, backendUrl]);

  const retryConnection = useCallback(
    (nextBackendUrl?: string | null) => {
      if (nextBackendUrl !== undefined) {
        const saved = setBackendBaseUrl(nextBackendUrl);
        setBackendUrlState(saved);
      }
      setConnectionError(null);
      setIsStaticHostDetected(false);
      wsRef.current?.close();
      wsRef.current = null;
      void fetchInitialSnapshot(0);
    },
    [fetchInitialSnapshot],
  );

  const createStream = useCallback(async (payload: CreateStreamPayload) => {
    const res = await apiJson<{ stream: StreamConfigPublic }>('/api/streams', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return res.stream;
  }, []);

  const updateStreamConfig = useCallback(async (streamId: string, patch: StreamConfigPatch) => {
    const res = await apiJson<{ stream: StreamConfigPublic }>(`/api/streams/${streamId}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    return res.stream;
  }, []);

  const deleteStream = useCallback(async (streamId: string) => {
    await apiJson<{ deleted: boolean }>(`/api/streams/${streamId}`, {
      method: 'DELETE',
    });
  }, []);

  const startStream = useCallback(async (streamId: string) => {
    const res = await apiJson<{ stream: StreamConfigPublic }>(`/api/streams/${streamId}/start`, {
      method: 'POST',
    });
    return res.stream;
  }, []);

  const stopStream = useCallback(async (streamId: string) => {
    const res = await apiJson<{ stream: StreamConfigPublic }>(`/api/streams/${streamId}/stop`, {
      method: 'POST',
    });
    return res.stream;
  }, []);

  const restartStream = useCallback(async (streamId: string) => {
    const res = await apiJson<{ stream: StreamConfigPublic }>(`/api/streams/${streamId}/restart`, {
      method: 'POST',
    });
    return res.stream;
  }, []);

  const clearLogs = useCallback(async (streamId: string) => {
    await apiJson<{ cleared: boolean }>(`/api/streams/${streamId}/logs`, {
      method: 'DELETE',
    });
    setLogsByStream((prev) => ({ ...prev, [streamId]: [] }));
  }, []);

  const deleteVideo = useCallback(async (videoId: string) => {
    await apiJson<{ deleted: boolean }>(`/api/videos/${videoId}`, {
      method: 'DELETE',
    });
  }, []);

  const updateSettings = useCallback(async (patch: Partial<PlatformSettings>) => {
    const res = await apiJson<{ settings: PlatformSettings }>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    return res.settings;
  }, []);

  const uploadVideoWithProgress = useCallback(
    async (
      file: File,
      onProgress: (pct: number, detail?: UploadProgressDetail) => void,
      signal?: AbortSignal,
    ): Promise<VideoAsset> => {
      const initRes = await apiJson<{ uploadId: string; chunkSizeBytes: number }>(
        '/api/videos/upload/init',
        {
          method: 'POST',
          signal,
          body: JSON.stringify({
            filename: file.name,
            sizeBytes: file.size,
            mimeType: file.type || 'video/mp4',
          }),
        },
      );

      const { uploadId, chunkSizeBytes } = initRes;
      const totalBytes = file.size;
      const chunks: Array<{ start: number; end: number }> = [];
      for (let offset = 0; offset < totalBytes; offset += chunkSizeBytes) {
        chunks.push({ start: offset, end: Math.min(totalBytes, offset + chunkSizeBytes) });
      }

      const startTimeMs = Date.now();
      let completedBytes = 0;
      const inFlightBytes = new Map<number, number>();
      let nextChunkIndex = 0;

      const emitProgress = (phase: 'uploading' | 'processing') => {
        let activeLoaded = 0;
        for (const v of inFlightBytes.values()) {
          activeLoaded += v;
        }
        const totalUploaded = Math.min(totalBytes, completedBytes + activeLoaded);
        const elapsedSec = Math.max(0.1, (Date.now() - startTimeMs) / 1000);
        const speedBytesPerSec = totalUploaded / elapsedSec;
        const pct =
          totalBytes > 0 ? Math.min(100, Math.round((totalUploaded / totalBytes) * 100)) : 100;
        onProgress(pct, {
          percent: pct,
          uploadedBytes: totalUploaded,
          totalBytes,
          speedBytesPerSec,
          phase,
        });
      };

      const sendChunkXhr = (chunkIdx: number, start: number, blob: Blob) =>
        new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new DOMException('Upload cancelled', 'AbortError'));
            return;
          }

          const xhr = new XMLHttpRequest();
          xhr.open('PUT', apiUrl(`/api/videos/upload/${uploadId}/chunk?offset=${start}`));
          xhr.setRequestHeader('Content-Type', 'application/octet-stream');
          xhr.timeout = 90_000;

          const onAbort = () => {
            xhr.abort();
            reject(new DOMException('Upload cancelled', 'AbortError'));
          };
          signal?.addEventListener('abort', onAbort, { once: true });

          const cleanup = () => {
            signal?.removeEventListener('abort', onAbort);
            inFlightBytes.delete(chunkIdx);
          };

          xhr.upload.onprogress = (ev) => {
            if (ev.lengthComputable) {
              inFlightBytes.set(chunkIdx, Math.min(blob.size, ev.loaded));
              emitProgress('uploading');
            }
          };

          xhr.onload = () => {
            cleanup();
            if (xhr.status >= 200 && xhr.status < 300) {
              resolve();
              return;
            }
            let message = `Chunk upload failed (${xhr.status})`;
            try {
              const parsed = JSON.parse(xhr.responseText) as { error?: string };
              if (parsed.error) message = parsed.error;
            } catch {
              // ignore non-JSON body
            }
            reject(new Error(message));
          };

          xhr.onerror = () => {
            cleanup();
            reject(new Error('Network interruption during chunk upload.'));
          };

          xhr.ontimeout = () => {
            cleanup();
            reject(new Error('Chunk upload timed out.'));
          };

          xhr.send(blob);
        });

      const uploadSingleChunkWithRetry = async (chunkIdx: number, start: number, end: number) => {
        const blob = file.slice(start, end);
        let lastErr: unknown;
        for (let attempt = 0; attempt < 5; attempt++) {
          if (signal?.aborted) {
            throw new DOMException('Upload cancelled', 'AbortError');
          }
          try {
            await sendChunkXhr(chunkIdx, start, blob);
            completedBytes += end - start;
            emitProgress('uploading');
            return;
          } catch (err) {
            if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
              throw err;
            }
            lastErr = err;
            await new Promise((r) => setTimeout(r, Math.min(5000, 700 * (attempt + 1))));
          }
        }
        throw lastErr instanceof Error ? lastErr : new Error('Chunk upload failed.');
      };

      const concurrency = Math.min(2, Math.max(1, chunks.length));
      try {
        emitProgress('uploading');
        await Promise.all(
          Array.from({ length: concurrency }, async () => {
            while (nextChunkIndex < chunks.length) {
              const idx = nextChunkIndex++;
              const { start, end } = chunks[idx];
              await uploadSingleChunkWithRetry(idx, start, end);
            }
          }),
        );

        emitProgress('processing');
        const completed = await apiJson<{ video: VideoAsset }>(
          `/api/videos/upload/${uploadId}/complete`,
          {
            method: 'POST',
            signal,
          },
        );
        return completed.video;
      } catch (err) {
        void fetch(apiUrl(`/api/videos/upload/${uploadId}`), { method: 'DELETE' }).catch(() => {});
        if (err instanceof DOMException && err.name === 'AbortError') {
          throw new Error('Upload cancelled.');
        }
        throw err;
      }
    },
    [],
  );

  const uploadStreamThumbnail = useCallback(async (streamId: string, file: File) => {
    const formData = new FormData();
    formData.append('thumbnail', file);
    const response = await fetch(apiUrl(`/api/streams/${streamId}/thumbnail`), {
      method: 'POST',
      body: formData,
    });
    const data = (await response.json().catch(() => ({}))) as {
      stream?: StreamConfigPublic;
      error?: string;
    };
    if (!response.ok || !data.stream) {
      throw new Error(data.error || `Upload failed (${response.status})`);
    }
    return data.stream;
  }, []);

  const deleteStreamThumbnail = useCallback(async (streamId: string) => {
    const res = await apiJson<{ stream: StreamConfigPublic }>(
      `/api/streams/${streamId}/thumbnail`,
      { method: 'DELETE' },
    );
    return res.stream;
  }, []);

  const uploadVideoThumbnail = useCallback(async (videoId: string, file: File) => {
    const formData = new FormData();
    formData.append('thumbnail', file);
    const response = await fetch(apiUrl(`/api/videos/${videoId}/thumbnail`), {
      method: 'POST',
      body: formData,
    });
    const data = (await response.json().catch(() => ({}))) as {
      video?: VideoAsset;
      error?: string;
    };
    if (!response.ok || !data.video) {
      throw new Error(data.error || `Upload failed (${response.status})`);
    }
    return data.video;
  }, []);

  const captureVideoThumbnail = useCallback(async (videoId: string, timestampSec: number) => {
    const res = await apiJson<{ video: VideoAsset }>(`/api/videos/${videoId}/thumbnail/capture`, {
      method: 'POST',
      body: JSON.stringify({ timestampSec }),
    });
    return res.video;
  }, []);

  const fetchYoutubeBroadcasts = useCallback(async (accessToken: string) => {
    const res = await apiJson<{ broadcasts: YouTubeBroadcastItem[] }>('/api/youtube/broadcasts', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });
    return res.broadcasts;
  }, []);

  const pushThumbnailToYoutube = useCallback(
    async (
      streamId: string,
      accessToken: string,
      broadcastId: string,
      broadcastTitle?: string | null,
    ) => {
      const res = await apiJson<{ stream: StreamConfigPublic }>(
        `/api/streams/${streamId}/youtube-thumbnail`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ broadcastId, broadcastTitle }),
        },
      );
      return res.stream;
    },
    [],
  );

  return {
    wsState,
    isLoaded,
    connectionError,
    isStaticHostDetected,
    backendUrl,
    retryConnection,
    streams,
    videos,
    history,
    settings,
    logsByStream,
    system,
    createStream,
    updateStreamConfig,
    deleteStream,
    startStream,
    stopStream,
    restartStream,
    clearLogs,
    deleteVideo,
    updateSettings,
    uploadVideoWithProgress,
    uploadStreamThumbnail,
    deleteStreamThumbnail,
    uploadVideoThumbnail,
    captureVideoThumbnail,
    fetchYoutubeBroadcasts,
    pushThumbnailToYoutube,
  };
}
