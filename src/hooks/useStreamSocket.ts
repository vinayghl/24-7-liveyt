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

export function useStreamSocket() {
  const [wsState, setWsState] = useState<WsConnectionState>('connecting');
  const [isLoaded, setIsLoaded] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [isStaticHostDetected, setIsStaticHostDetected] = useState(false);
  const [backendUrl, setBackendUrlState] = useState<string>(() => getBackendBaseUrl());
  const [streams, setStreams] = useState<StreamConfigPublic[]>([]);
  const [videos, setVideos] = useState<VideoAsset[]>([]);
  const [history, setHistory] = useState<StreamSessionRecord[]>([]);
  const [settings, setSettings] = useState<PlatformSettings | null>(null);
  const [logsByStream, setLogsByStream] = useState<Record<string, StreamLogEntry[]>>({});
  const [system, setSystem] = useState<SystemInfo | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const hasActiveStreamRef = useRef(false);

  useEffect(() => {
    hasActiveStreamRef.current = streams.some(
      (s) =>
        s.desiredState === 'running' ||
        s.status === 'LIVE' ||
        s.status === 'CONNECTING' ||
        s.status === 'RECONNECTING',
    );
  }, [streams]);

  const fetchInitialSnapshot = useCallback(async (attempt = 0) => {
    try {
      const bootstrap = await apiJson<{
        streams: StreamConfigPublic[];
        videos: VideoAsset[];
        history: StreamSessionRecord[];
        settings: PlatformSettings;
        logsByStream: Record<string, StreamLogEntry[]>;
        system: SystemInfo;
      }>('/api/bootstrap');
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
        return;
      }
      if (attempt < 4) {
        const delayMs = Math.min(2000, 600 * (attempt + 1));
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
      void fetch(apiUrl('/api/health?keepalive=client'), { cache: 'no-store' }).catch(() => {});
    }, 180_000);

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
