import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  PlatformSettings,
  StreamConfigPublic,
  StreamLogEntry,
  StreamSessionRecord,
  SystemInfo,
  VideoAsset,
  VideoQualityPreset,
  WsServerEvent,
} from '../types/streaming';

export type WsConnectionState = 'connecting' | 'connected' | 'disconnected';

export interface StreamConfigPatch {
  title?: string;
  rtmpUrl?: string;
  streamKey?: string;
  clearStreamKey?: boolean;
  videoId?: string | null;
  loop?: boolean;
  quality?: VideoQualityPreset;
  fps?: 30 | 60;
  autoReconnect?: boolean;
}

export interface CreateStreamPayload {
  title: string;
  rtmpUrl: string;
  streamKey?: string;
  videoId?: string | null;
  loop: boolean;
  quality: VideoQualityPreset;
  fps: 30 | 60;
  autoReconnect: boolean;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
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
  const [streams, setStreams] = useState<StreamConfigPublic[]>([]);
  const [videos, setVideos] = useState<VideoAsset[]>([]);
  const [history, setHistory] = useState<StreamSessionRecord[]>([]);
  const [settings, setSettings] = useState<PlatformSettings | null>(null);
  const [logsByStream, setLogsByStream] = useState<Record<string, StreamLogEntry[]>>({});
  const [system, setSystem] = useState<SystemInfo | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const fetchInitialSnapshot = useCallback(async (attempt = 0) => {
    try {
      const [streamsRes, videosRes, historyRes, settingsRes, systemRes] = await Promise.all([
        apiJson<{ streams: StreamConfigPublic[] }>('/api/streams'),
        apiJson<{ videos: VideoAsset[] }>('/api/videos'),
        apiJson<{ history: StreamSessionRecord[] }>('/api/history'),
        apiJson<{ settings: PlatformSettings }>('/api/settings'),
        apiJson<SystemInfo>('/api/system/info'),
      ]);
      if (!mountedRef.current) return;
      setStreams(streamsRes.streams);
      setVideos(videosRes.videos);
      setHistory(historyRes.history);
      setSettings(settingsRes.settings);
      setSystem(systemRes);
      setIsLoaded(true);
    } catch {
      if (mountedRef.current && attempt < 5) {
        window.setTimeout(() => {
          void fetchInitialSnapshot(attempt + 1);
        }, 1500);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void fetchInitialSnapshot();

    const connect = () => {
      if (!mountedRef.current) return;
      setWsState('connecting');
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(`${protocol}//${window.location.host}/ws`);
      wsRef.current = socket;

      socket.onopen = () => {
        if (!mountedRef.current) return;
        setWsState('connected');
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
        if (!mountedRef.current) return;
        setWsState('disconnected');
        reconnectTimerRef.current = window.setTimeout(() => {
          connect();
        }, 2500);
      };

      socket.onerror = () => {
        socket.close();
      };
    };

    connect();

    return () => {
      mountedRef.current = false;
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
      }
      wsRef.current?.close();
    };
  }, [fetchInitialSnapshot]);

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
      let nextChunkIndex = 0;

      const emitProgress = (phase: 'uploading' | 'processing') => {
        const elapsedSec = Math.max(0.1, (Date.now() - startTimeMs) / 1000);
        const speedBytesPerSec = completedBytes / elapsedSec;
        const pct = totalBytes > 0 ? Math.min(100, Math.round((completedBytes / totalBytes) * 100)) : 100;
        onProgress(pct, {
          percent: pct,
          uploadedBytes: completedBytes,
          totalBytes,
          speedBytesPerSec,
          phase,
        });
      };

      const uploadSingleChunkWithRetry = async (start: number, end: number) => {
        const blob = file.slice(start, end);
        let lastErr: unknown;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (signal?.aborted) {
            throw new DOMException('Upload cancelled', 'AbortError');
          }
          try {
            const resp = await fetch(`/api/videos/upload/${uploadId}/chunk?offset=${start}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/octet-stream' },
              body: blob,
              signal,
            });
            if (!resp.ok) {
              const errData = (await resp.json().catch(() => ({}))) as { error?: string };
              throw new Error(errData.error || `Chunk upload failed (${resp.status})`);
            }
            completedBytes += end - start;
            emitProgress('uploading');
            return;
          } catch (err) {
            if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
              throw err;
            }
            lastErr = err;
            await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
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
              await uploadSingleChunkWithRetry(start, end);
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
        void fetch(`/api/videos/upload/${uploadId}`, { method: 'DELETE' }).catch(() => {});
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
    const response = await fetch(`/api/streams/${streamId}/thumbnail`, {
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
    const response = await fetch(`/api/videos/${videoId}/thumbnail`, {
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

  return {
    wsState,
    isLoaded,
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
  };
}
