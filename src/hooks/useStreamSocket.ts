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

  const fetchInitialSnapshot = useCallback(async () => {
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
      // Initial HTTP fallback errors will retry via WebSocket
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
    (file: File, onProgress: (pct: number) => void): Promise<VideoAsset> => {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        const formData = new FormData();
        formData.append('video', file);

        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) {
            onProgress(Math.round((event.loaded / event.total) * 100));
          }
        };

        xhr.onload = () => {
          try {
            const parsed = JSON.parse(xhr.responseText || '{}') as {
              video?: VideoAsset;
              error?: string;
            };
            if (xhr.status >= 200 && xhr.status < 300 && parsed.video) {
              resolve(parsed.video);
            } else {
              reject(new Error(parsed.error || `Upload failed (${xhr.status})`));
            }
          } catch {
            reject(new Error('Unexpected response from upload server.'));
          }
        };

        xhr.onerror = () => reject(new Error('Network error during video upload.'));
        xhr.open('POST', '/api/videos/upload');
        xhr.send(formData);
      });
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
