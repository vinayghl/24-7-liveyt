import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Download,
  Eye,
  EyeOff,
  Film,
  ImagePlus,
  Lock,
  Play,
  Repeat,
  RotateCcw,
  RotateCw,
  Save,
  Square,
  Terminal,
  Trash2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { StreamConfigPatch, UploadProgressDetail } from '../hooks/useStreamSocket';
import type {
  StreamConfigPublic,
  StreamLogEntry,
  VideoAsset,
  VideoQualityPreset,
} from '../types/streaming';
import { computeElapsedSec, formatBytes, formatDuration, formatTimeOnly } from '../utils/format';
import { StatusIndicator } from './StatusIndicator';
import { ThumbnailFrame } from './ThumbnailFrame';
import { VideoUploader } from './VideoUploader';

interface DashboardViewProps {
  streams: StreamConfigPublic[];
  selectedStreamId: string;
  onSelectStream: (id: string) => void;
  videos: VideoAsset[];
  logsByStream: Record<string, StreamLogEntry[]>;
  maxUploadBytes: number;
  onSaveConfig: (streamId: string, patch: StreamConfigPatch) => Promise<StreamConfigPublic>;
  onStartStream: (streamId: string) => Promise<StreamConfigPublic>;
  onStopStream: (streamId: string) => Promise<StreamConfigPublic>;
  onRestartStream: (streamId: string) => Promise<StreamConfigPublic>;
  onClearLogs: (streamId: string) => Promise<void>;
  onUploadVideo: (
    file: File,
    onProgress: (pct: number, detail?: UploadProgressDetail) => void,
    signal?: AbortSignal,
  ) => Promise<VideoAsset>;
  onUploadStreamThumbnail: (streamId: string, file: File) => Promise<StreamConfigPublic>;
  onDeleteStreamThumbnail: (streamId: string) => Promise<StreamConfigPublic>;
  onNotify: (kind: 'success' | 'error', text: string) => void;
}

export function DashboardView({
  streams,
  selectedStreamId,
  onSelectStream,
  videos,
  logsByStream,
  maxUploadBytes,
  onSaveConfig,
  onStartStream,
  onStopStream,
  onRestartStream,
  onClearLogs,
  onUploadVideo,
  onUploadStreamThumbnail,
  onDeleteStreamThumbnail,
  onNotify,
}: DashboardViewProps) {
  const activeStream = streams.find((s) => s.id === selectedStreamId) ?? streams[0] ?? null;
  const activeStreamId = activeStream?.id ?? '';

  const [title, setTitle] = useState('');
  const [rtmpUrl, setRtmpUrl] = useState('rtmps://a.rtmps.youtube.com/live2');
  const [streamKey, setStreamKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [videoId, setVideoId] = useState<string>('');
  const [loop, setLoop] = useState(true);
  const [quality, setQuality] = useState<VideoQualityPreset>('720p');
  const [fps, setFps] = useState<30 | 60>(30);
  const [autoReconnect, setAutoReconnect] = useState(true);

  const [busyAction, setBusyAction] = useState<'save' | 'start' | 'stop' | 'restart' | 'thumb' | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [logFilter, setLogFilter] = useState<'all' | 'error'>('all');
  const [mutedPreview, setMutedPreview] = useState(true);
  const [previewError, setPreviewError] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const logsEndRef = useRef<HTMLDivElement | null>(null);
  const thumbInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!activeStream) return;
    setTitle(activeStream.title);
    setRtmpUrl(activeStream.rtmpUrl);
    setVideoId(activeStream.videoId ?? '');
    setLoop(activeStream.loop);
    setQuality(activeStream.quality);
    setFps(activeStream.fps);
    setAutoReconnect(activeStream.autoReconnect);
    setStreamKey('');
    setFormError(null);
  }, [activeStream?.id]);

  useEffect(() => {
    if (!activeStream) return;
    if (activeStream.videoId && activeStream.videoId !== videoId && activeStream.status !== 'OFFLINE') {
      setVideoId(activeStream.videoId);
    }
    if (activeStream.status !== 'OFFLINE' && activeStream.rtmpUrl !== rtmpUrl) {
      setRtmpUrl(activeStream.rtmpUrl);
    }
  }, [activeStream?.videoId, activeStream?.rtmpUrl, activeStream?.status]);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const logs = logsByStream[activeStreamId] ?? [];
  const filteredLogs = logFilter === 'error' ? logs.filter((l) => l.level === 'error') : logs;

  useEffect(() => {
    logsEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [filteredLogs.length]);

  const selectedVideo = videos.find((v) => v.id === (videoId || activeStream?.videoId)) ?? null;
  const isRunning =
    activeStream?.status === 'LIVE' ||
    activeStream?.status === 'CONNECTING' ||
    activeStream?.status === 'RECONNECTING';

  useEffect(() => {
    setPreviewError(false);
  }, [selectedVideo?.id]);

  if (!activeStream) {
    return (
      <div className="rounded-xl border border-white/[0.08] bg-[#111318] p-8 text-center">
        <p className="text-sm text-zinc-400">Loading stream workspace...</p>
      </div>
    );
  }

  const hasCustomThumb = Boolean(activeStream.thumbnailFilename);
  const effectiveThumbSrc = activeStream.thumbnailFilename
    ? `/api/streams/${activeStream.id}/thumbnail?v=${encodeURIComponent(activeStream.thumbnailUpdatedAt || '')}`
    : selectedVideo?.thumbnailFilename
      ? `/api/videos/${selectedVideo.id}/thumbnail?v=${encodeURIComponent(selectedVideo.thumbnailUpdatedAt || '')}`
      : null;

  const uptimeSec =
    activeStream.status === 'LIVE' ||
    activeStream.status === 'CONNECTING' ||
    activeStream.status === 'RECONNECTING'
      ? computeElapsedSec(activeStream.startedAt, nowMs)
      : 0;

  const liveDurationSec =
    activeStream.status === 'LIVE'
      ? computeElapsedSec(activeStream.lastLiveAt || activeStream.startedAt, nowMs)
      : 0;

  const buildPatch = (): StreamConfigPatch => {
    const patch: StreamConfigPatch = {
      title: title.trim() || activeStream.title,
      rtmpUrl: rtmpUrl.trim(),
      videoId: videoId || null,
      loop,
      quality,
      fps,
      autoReconnect,
    };
    if (streamKey.trim()) {
      patch.streamKey = streamKey.trim();
    }
    return patch;
  };

  const handleSave = async () => {
    setFormError(null);
    setBusyAction('save');
    try {
      await onSaveConfig(activeStream.id, buildPatch());
      setStreamKey('');
      onNotify('success', 'Stream configuration encrypted and saved.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save configuration.';
      setFormError(msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handleStart247 = async () => {
    setFormError(null);
    setBusyAction('start');
    try {
      if (!isRunning) {
        await onSaveConfig(activeStream.id, buildPatch());
        setStreamKey('');
      }
      await onStartStream(activeStream.id);
      onNotify('success', 'Broadcast worker started. Connecting to YouTube RTMPS...');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to start broadcast.';
      setFormError(msg);
      onNotify('error', msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handleStop = async () => {
    setFormError(null);
    setBusyAction('stop');
    try {
      await onStopStream(activeStream.id);
      onNotify('success', 'Broadcast stopped.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to stop broadcast.';
      onNotify('error', msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handleRestart = async () => {
    setFormError(null);
    setBusyAction('restart');
    try {
      await onRestartStream(activeStream.id);
      onNotify('success', 'Broadcast worker restarting...');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to restart broadcast.';
      onNotify('error', msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handleThumbnailUpload = async (file: File | undefined) => {
    if (!file) return;
    setBusyAction('thumb');
    try {
      await onUploadStreamThumbnail(activeStream.id, file);
      onNotify('success', 'Stream thumbnail updated.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to upload thumbnail.');
    } finally {
      setBusyAction(null);
      if (thumbInputRef.current) thumbInputRef.current.value = '';
    }
  };

  const handleResetThumbnail = async () => {
    setBusyAction('thumb');
    try {
      await onDeleteStreamThumbnail(activeStream.id);
      onNotify('success', 'Custom thumbnail removed. Using video frame preview.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to reset thumbnail.');
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Top Broadcast Control Strip */}
      <section className="rounded-xl border border-white/[0.08] bg-gradient-to-b from-white/[0.03] to-[#111318] p-5">
        <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-start sm:items-center gap-4 min-w-0">
            <ThumbnailFrame
              src={effectiveThumbSrc}
              alt={`${activeStream.title} cover thumbnail`}
              className="hidden sm:block h-14 w-24 shrink-0 rounded-lg"
              iconClassName="h-5 w-5 text-zinc-600"
            />
            <div className="space-y-1.5 min-w-0">
              <div className="flex flex-wrap items-center gap-3">
                <StatusIndicator status={activeStream.status} />
                {streams.length > 1 ? (
                  <select
                    aria-label="Select active stream channel"
                    value={activeStream.id}
                    onChange={(e) => onSelectStream(e.target.value)}
                    className="rounded-md border border-white/[0.1] bg-[#161922] px-3 py-1.5 text-sm font-semibold text-zinc-100 focus:border-rose-500/60 focus:outline-none"
                  >
                    {streams.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.title} ({s.status})
                      </option>
                    ))}
                  </select>
                ) : (
                  <h2 className="font-display text-lg font-semibold text-zinc-100 truncate">
                    {activeStream.title}
                  </h2>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-zinc-400">
                <span className="truncate max-w-xs text-zinc-300 font-medium">
                  {selectedVideo ? selectedVideo.originalName : 'No video selected'}
                </span>
                <span aria-hidden="true">·</span>
                <span>{activeStream.loop ? 'Looping indefinitely' : 'Play once'}</span>
                <span aria-hidden="true">·</span>
                <span className="font-mono">{activeStream.quality.toUpperCase()}</span>
                {activeStream.telemetry && activeStream.status === 'LIVE' && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono text-emerald-400">
                      {activeStream.telemetry.bitrateKbps} kbps · {activeStream.telemetry.fps.toFixed(1)} fps
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Live Metrics & Primary Controls */}
          <div className="flex flex-wrap items-center justify-between gap-4 sm:gap-6">
            <div className="flex items-center gap-5 sm:gap-6 sm:border-r sm:border-white/[0.08] sm:pr-6">
              <div>
                <p className="text-xs text-zinc-500">Live Duration</p>
                <p className="font-mono text-lg font-semibold text-zinc-100 tabular-nums">
                  {formatDuration(liveDurationSec)}
                </p>
              </div>
              <div>
                <p className="text-xs text-zinc-500">Session Uptime</p>
                <p className="font-mono text-lg font-semibold text-zinc-100 tabular-nums">
                  {formatDuration(uptimeSec)}
                </p>
              </div>
              <div>
                <p className="text-xs text-zinc-500">Loop Status</p>
                <p className="flex items-center gap-1.5 text-sm font-medium text-zinc-200 mt-0.5">
                  <Repeat
                    className={`h-3.5 w-3.5 ${activeStream.loop ? 'text-emerald-400' : 'text-zinc-500'}`}
                  />
                  {activeStream.loop ? 'Active' : 'Off'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2.5">
              {!isRunning ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleStart247()}
                  className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-rose-500 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  {busyAction === 'start' ? 'Starting...' : 'Start Streaming'}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleRestart()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-white/[0.05] px-3.5 py-2.5 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/[0.1] disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <RotateCw
                      className={`h-3.5 w-3.5 ${busyAction === 'restart' ? 'animate-spin' : ''}`}
                    />
                    Restart
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleStop()}
                    className="inline-flex items-center gap-2 rounded-lg border border-red-500/40 bg-red-500/15 px-4 py-2.5 text-xs font-semibold text-red-200 transition-colors hover:bg-red-500/25 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" />
                    {busyAction === 'stop' ? 'Stopping...' : 'Stop Streaming'}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>

        {activeStream.lastError && (
          <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
            <div className="min-w-0 flex-1">
              <span className="font-semibold text-red-100">Broadcast Engine Alert: </span>
              <span className="font-mono [overflow-wrap:anywhere]">{activeStream.lastError}</span>
            </div>
          </div>
        )}
      </section>

      {/* Main 2-Column Workspace */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12 items-start">
        {/* Left Column: Live Preview & Streaming Logs */}
        <div className="space-y-6 xl:col-span-7">
          {/* Live Preview Player */}
          <section className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#111318]">
            <div className="flex items-center justify-between border-b border-white/[0.08] px-4 py-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <Film className="h-4 w-4 text-zinc-400 shrink-0" />
                <h3 className="font-display text-sm font-semibold text-zinc-100 truncate">
                  {activeStream.status === 'LIVE'
                    ? 'Live Feed Source Preview'
                    : 'Broadcast Video Preview'}
                </h3>
              </div>
              <div className="flex items-center gap-3 text-xs text-zinc-400 shrink-0">
                {selectedVideo && (
                  <span className="hidden sm:inline font-mono">
                    {selectedVideo.width}×{selectedVideo.height} · {selectedVideo.videoCodec}
                  </span>
                )}
                {selectedVideo && (
                  <button
                    type="button"
                    onClick={() => setMutedPreview((m) => !m)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.1] bg-white/[0.04] px-2.5 py-1 text-xs text-zinc-200 hover:bg-white/[0.08] cursor-pointer"
                  >
                    {mutedPreview ? (
                      <>
                        <VolumeX className="h-3.5 w-3.5" />
                        Muted
                      </>
                    ) : (
                      <>
                        <Volume2 className="h-3.5 w-3.5" />
                        Audio On
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>

            <div className="relative aspect-video w-full bg-black">
              {selectedVideo && !previewError ? (
                <>
                  <video
                    key={selectedVideo.id}
                    src={`/api/videos/${selectedVideo.id}/content`}
                    poster={effectiveThumbSrc ?? undefined}
                    controls
                    autoPlay={activeStream.status === 'LIVE'}
                    loop={loop}
                    muted={mutedPreview}
                    playsInline
                    onError={() => setPreviewError(true)}
                    className="h-full w-full object-contain"
                  />
                  <div className="pointer-events-none absolute top-3 left-3 flex items-center gap-2 rounded-md bg-black/75 px-2.5 py-1 backdrop-blur-sm border border-white/10">
                    <StatusIndicator status={activeStream.status} size="sm" />
                    <span className="text-xs text-zinc-200 font-medium truncate max-w-[200px]">
                      {selectedVideo.originalName}
                    </span>
                  </div>
                </>
              ) : (
                <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-6 text-center">
                  <Film className="h-9 w-9 text-zinc-600" />
                  <p className="text-sm font-medium text-zinc-300">
                    {previewError
                      ? 'Browser preview unavailable for this container format'
                      : 'No video selected for preview'}
                  </p>
                  <p className="max-w-sm text-xs text-zinc-500">
                    {previewError
                      ? 'MKV or non-web codecs still transcode and broadcast normally via FFmpeg to YouTube RTMPS.'
                      : 'Upload an MP4, MOV, or MKV file or select one from your library in the configuration panel.'}
                  </p>
                </div>
              )}
            </div>

            {/* Live FFmpeg Telemetry Strip */}
            <div className="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.06] border-t border-white/[0.08] bg-white/[0.015]">
              <div className="px-4 py-2.5">
                <p className="text-xs text-zinc-500">Bitrate</p>
                <p className="font-mono text-sm font-medium text-zinc-200 tabular-nums">
                  {activeStream.telemetry ? `${activeStream.telemetry.bitrateKbps} kbps` : '—'}
                </p>
              </div>
              <div className="px-4 py-2.5">
                <p className="text-xs text-zinc-500">Output FPS</p>
                <p className="font-mono text-sm font-medium text-zinc-200 tabular-nums">
                  {activeStream.telemetry ? `${activeStream.telemetry.fps.toFixed(1)} fps` : '—'}
                </p>
              </div>
              <div className="px-4 py-2.5">
                <p className="text-xs text-zinc-500">Encoded Frames</p>
                <p className="font-mono text-sm font-medium text-zinc-200 tabular-nums">
                  {activeStream.telemetry ? activeStream.telemetry.frame.toLocaleString() : '—'}
                </p>
              </div>
              <div className="px-4 py-2.5">
                <p className="text-xs text-zinc-500">Encode Speed</p>
                <p className="font-mono text-sm font-medium text-zinc-200 tabular-nums">
                  {activeStream.telemetry ? activeStream.telemetry.speed : '—'}
                </p>
              </div>
            </div>
          </section>

          {/* Real-Time Streaming Logs */}
          <section className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#111318]">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] px-4 py-3">
              <div className="flex items-center gap-2">
                <Terminal className="h-4 w-4 text-zinc-400" />
                <h3 className="font-display text-sm font-semibold text-zinc-100">
                  FFmpeg Engine Logs
                </h3>
              </div>
              <div className="flex items-center gap-2">
                <div className="flex items-center rounded-md border border-white/[0.08] bg-black/30 p-0.5">
                  <button
                    type="button"
                    onClick={() => setLogFilter('all')}
                    className={`rounded px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                      logFilter === 'all'
                        ? 'bg-white/[0.1] text-zinc-100'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    All ({logs.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setLogFilter('error')}
                    className={`rounded px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                      logFilter === 'error'
                        ? 'bg-red-500/20 text-red-200'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    Errors ({logs.filter((l) => l.level === 'error').length})
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => void onClearLogs(activeStream.id)}
                  title="Clear log output"
                  className="inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.03] px-2.5 py-1 text-xs text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Clear
                </button>
              </div>
            </div>

            <div className="h-64 overflow-y-auto bg-[#0B0C10] p-3.5 font-mono text-xs leading-relaxed">
              {filteredLogs.length === 0 ? (
                <div className="flex h-full items-center justify-center text-zinc-600">
                  No log entries recorded for this channel yet.
                </div>
              ) : (
                <div className="space-y-1.5">
                  {filteredLogs.map((entry) => (
                    <div key={entry.id} className="flex items-start gap-2.5">
                      <span className="shrink-0 text-zinc-600 select-none">
                        {formatTimeOnly(entry.timestamp)}
                      </span>
                      <span
                        className={`shrink-0 uppercase text-[11px] font-semibold w-11 ${
                          entry.level === 'error'
                            ? 'text-red-400'
                            : entry.level === 'warn'
                              ? 'text-amber-400'
                              : 'text-zinc-500'
                        }`}
                      >
                        {entry.level}
                      </span>
                      <span
                        className={`[overflow-wrap:anywhere] ${
                          entry.level === 'error'
                            ? 'text-red-200'
                            : entry.level === 'warn'
                              ? 'text-amber-200'
                              : 'text-zinc-300'
                        }`}
                      >
                        {entry.message}
                      </span>
                    </div>
                  ))}
                  <div ref={logsEndRef} />
                </div>
              )}
            </div>
          </section>
        </div>

        {/* Right Column: Structured Stream Configuration */}
        <section className="rounded-xl border border-white/[0.08] bg-[#111318] p-5 xl:col-span-5">
          <div className="flex items-center justify-between border-b border-white/[0.08] pb-3.5">
            <div>
              <h3 className="font-display text-base font-semibold text-zinc-100">
                Stream Configuration
              </h3>
              <p className="text-xs text-zinc-400 mt-0.5">
                Server-side persistent RTMP/RTMPS broadcast settings
              </p>
            </div>
            <span className="inline-flex items-center gap-1.5 text-xs text-emerald-400 whitespace-nowrap shrink-0">
              <Lock className="h-3.5 w-3.5" />
              AES-256 Encrypted
            </span>
          </div>

          {isRunning && (
            <div className="mt-4 rounded-lg border border-amber-500/25 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
              Broadcast is currently active. Stop the stream to change destination credentials, video source, or encoding settings. Stream thumbnails can be updated anytime.
            </div>
          )}

          {formError && (
            <div className="mt-4 flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
              <span>{formError}</span>
            </div>
          )}

          <div className="mt-5 space-y-5">
            {/* Group 1: Channel & Destination */}
            <div className="space-y-3.5">
              <p className="text-xs font-semibold text-zinc-300">1. Channel & Destination</p>

              <div>
                <label htmlFor="stream-title" className="block text-xs text-zinc-400 mb-1.5">
                  Stream Title <span className="text-zinc-600">(optional)</span>
                </label>
                <input
                  id="stream-title"
                  type="text"
                  disabled={isRunning}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. 24/7 Lofi Study Radio"
                  className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 text-sm text-zinc-100 placeholder-zinc-600 focus:border-rose-500/60 focus:outline-none disabled:opacity-60"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label htmlFor="rtmp-url" className="block text-xs text-zinc-400">
                    YouTube Ingest URL
                  </label>
                  <div className="flex items-center gap-2 text-[11px]">
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => setRtmpUrl('rtmps://a.rtmps.youtube.com/live2')}
                      className="text-zinc-400 hover:text-zinc-200 disabled:opacity-50 cursor-pointer"
                    >
                      RTMPS Primary
                    </button>
                    <span className="text-zinc-700">/</span>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => setRtmpUrl('rtmps://b.rtmps.youtube.com/live2?backup=1')}
                      className="text-zinc-400 hover:text-zinc-200 disabled:opacity-50 cursor-pointer"
                    >
                      RTMPS Backup
                    </button>
                  </div>
                </div>
                <input
                  id="rtmp-url"
                  type="text"
                  disabled={isRunning}
                  value={rtmpUrl}
                  onChange={(e) => setRtmpUrl(e.target.value)}
                  placeholder="rtmps://a.rtmps.youtube.com/live2"
                  className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 font-mono text-xs text-zinc-100 placeholder-zinc-600 focus:border-rose-500/60 focus:outline-none disabled:opacity-60"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label htmlFor="stream-key" className="block text-xs text-zinc-400">
                    YouTube Stream Key
                  </label>
                  {activeStream.hasStreamKey && (
                    <span className="font-mono text-[11px] text-emerald-400">
                      Saved ({activeStream.maskedStreamKey})
                    </span>
                  )}
                </div>
                <div className="relative">
                  <input
                    id="stream-key"
                    type={showKey ? 'text' : 'password'}
                    autoComplete="new-password"
                    disabled={isRunning}
                    value={streamKey}
                    onChange={(e) => setStreamKey(e.target.value)}
                    placeholder={
                      activeStream.hasStreamKey
                        ? 'Leave blank to keep stored encrypted key'
                        : 'xxxx-xxxx-xxxx-xxxx-xxxx'
                    }
                    className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] py-2 pl-3 pr-10 font-mono text-xs text-zinc-100 placeholder-zinc-600 focus:border-rose-500/60 focus:outline-none disabled:opacity-60"
                  />
                  <button
                    type="button"
                    aria-label={showKey ? 'Hide stream key' : 'Show stream key'}
                    onClick={() => setShowKey((s) => !s)}
                    className="absolute inset-y-0 right-0 flex items-center px-3 text-zinc-500 hover:text-zinc-200 cursor-pointer"
                  >
                    {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>
            </div>

            {/* Group 2: Media Source & Stream Thumbnail */}
            <div className="space-y-3.5 border-t border-white/[0.08] pt-4">
              <p className="text-xs font-semibold text-zinc-300">2. Broadcast Media & Thumbnail</p>

              <div className="space-y-2.5">
                <label htmlFor="video-select" className="block text-xs text-zinc-400">
                  Video Source
                </label>
                <select
                  id="video-select"
                  disabled={isRunning}
                  value={videoId}
                  onChange={(e) => setVideoId(e.target.value)}
                  className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 text-sm text-zinc-100 focus:border-rose-500/60 focus:outline-none disabled:opacity-60"
                >
                  <option value="">Select a video from library...</option>
                  {videos.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.originalName} ({formatDuration(v.durationSec)} · {formatBytes(v.sizeBytes)})
                    </option>
                  ))}
                </select>

                {!isRunning && (
                  <VideoUploader
                    compact
                    maxUploadBytes={maxUploadBytes}
                    onUpload={onUploadVideo}
                    onUploaded={(uploaded) => {
                      setVideoId(uploaded.id);
                      onNotify('success', `Selected ${uploaded.originalName} for broadcast.`);
                    }}
                  />
                )}
              </div>

              {/* Stream Thumbnail Option */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-zinc-400">
                    Stream Thumbnail (16:9 YouTube Cover)
                  </span>
                  <span className="text-[11px] text-zinc-500">
                    {hasCustomThumb
                      ? 'Custom image'
                      : selectedVideo?.thumbnailFilename
                        ? 'Auto from video'
                        : 'Not set'}
                  </span>
                </div>

                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                  <ThumbnailFrame
                    src={effectiveThumbSrc}
                    alt={`${activeStream.title} thumbnail`}
                    className="aspect-video w-full sm:w-36 shrink-0 rounded-lg"
                    iconClassName="h-5 w-5 text-zinc-600"
                  />

                  <div className="flex flex-1 flex-wrap gap-2">
                    <input
                      ref={thumbInputRef}
                      type="file"
                      accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"
                      onChange={(e) => void handleThumbnailUpload(e.target.files?.[0])}
                      className="sr-only"
                      id="stream-thumb-upload"
                    />
                    <label
                      htmlFor="stream-thumb-upload"
                      className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.12] bg-white/[0.05] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-white/[0.1] whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <ImagePlus className="h-3.5 w-3.5" />
                      {busyAction === 'thumb'
                        ? 'Uploading...'
                        : hasCustomThumb
                          ? 'Replace Image'
                          : 'Upload Thumbnail'}
                    </label>

                    {effectiveThumbSrc && (
                      <a
                        href={`/api/streams/${activeStream.id}/thumbnail?download=1`}
                        className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.1] bg-white/[0.03] px-3 py-1.5 text-xs text-zinc-300 hover:bg-white/[0.08] whitespace-nowrap shrink-0"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Download
                      </a>
                    )}

                    {hasCustomThumb && (
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => void handleResetThumbnail()}
                        className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.08] px-3 py-1.5 text-xs text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        Reset
                      </button>
                    )}
                  </div>
                </div>
                <p className="text-[11px] text-zinc-500">
                  Accepts JPG, PNG, or WebP up to 10 MB. Download anytime to upload into YouTube Studio Live Control Room.
                </p>
              </div>
            </div>

            {/* Group 3: Encoding & Reliability */}
            <div className="space-y-3.5 border-t border-white/[0.08] pt-4">
              <p className="text-xs font-semibold text-zinc-300">3. Encoding & Reliability</p>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="quality-preset" className="block text-xs text-zinc-400 mb-1.5">
                    Encoding Quality
                  </label>
                  <select
                    id="quality-preset"
                    disabled={isRunning}
                    value={quality}
                    onChange={(e) => setQuality(e.target.value as VideoQualityPreset)}
                    className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 text-xs text-zinc-100 focus:border-rose-500/60 focus:outline-none disabled:opacity-60"
                  >
                    <option value="720p">720p HD (3000 kbps)</option>
                    <option value="1080p">1080p Full HD (4500 kbps)</option>
                    <option value="480p">480p SD (1500 kbps)</option>
                    <option value="copy">Source Passthrough (Low CPU)</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="fps-select" className="block text-xs text-zinc-400 mb-1.5">
                    Target Frame Rate
                  </label>
                  <select
                    id="fps-select"
                    disabled={isRunning || quality === 'copy'}
                    value={fps}
                    onChange={(e) => setFps(Number(e.target.value) === 60 ? 60 : 30)}
                    className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 text-xs text-zinc-100 focus:border-rose-500/60 focus:outline-none disabled:opacity-60"
                  >
                    <option value={30}>30 FPS (Standard 24/7)</option>
                    <option value={60}>60 FPS (Smooth Motion)</option>
                  </select>
                </div>
              </div>

              <div className="space-y-2">
                <label className="flex items-center justify-between gap-3 rounded-lg border border-white/[0.07] bg-white/[0.02] px-3.5 py-2.5 cursor-pointer">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-zinc-200">Loop Video Indefinitely (24/7)</p>
                    <p className="text-[11px] text-zinc-500">
                      Passes -stream_loop -1 to FFmpeg for continuous playback
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    disabled={isRunning}
                    checked={loop}
                    onChange={(e) => setLoop(e.target.checked)}
                    className="h-4 w-4 accent-rose-600 cursor-pointer disabled:opacity-50"
                  />
                </label>

                <label className="flex items-center justify-between gap-3 rounded-lg border border-white/[0.07] bg-white/[0.02] px-3.5 py-2.5 cursor-pointer">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-zinc-200">Auto-Reconnect on Drop</p>
                    <p className="text-[11px] text-zinc-500">
                      Automatically restarts FFmpeg after temporary network drops
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    disabled={isRunning}
                    checked={autoReconnect}
                    onChange={(e) => setAutoReconnect(e.target.checked)}
                    className="h-4 w-4 accent-rose-600 cursor-pointer disabled:opacity-50"
                  />
                </label>
              </div>
            </div>

            {/* Action Buttons */}
            <div className="space-y-2.5 border-t border-white/[0.08] pt-4">
              {!isRunning ? (
                <>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleStart247()}
                    className="flex w-full items-center justify-center gap-2 rounded-lg bg-rose-600 px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-rose-500 disabled:opacity-50 cursor-pointer"
                  >
                    <Play className="h-4 w-4 fill-current" />
                    {busyAction === 'start' ? 'STARTING 24/7 STREAM...' : 'START 24/7 STREAMING'}
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleSave()}
                    className="flex w-full items-center justify-center gap-2 rounded-lg border border-white/[0.1] bg-white/[0.04] px-4 py-2.5 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/[0.08] disabled:opacity-50 cursor-pointer"
                  >
                    <Save className="h-3.5 w-3.5" />
                    {busyAction === 'save' ? 'Saving...' : 'Save Configuration Only'}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleStop()}
                  className="flex w-full items-center justify-center gap-2 rounded-lg border border-red-500/40 bg-red-500/15 px-4 py-3 text-sm font-semibold text-red-200 transition-colors hover:bg-red-500/25 disabled:opacity-50 cursor-pointer"
                >
                  <Square className="h-4 w-4 fill-current" />
                  {busyAction === 'stop' ? 'STOPPING STREAM...' : 'STOP 24/7 STREAMING'}
                </button>
              )}
            </div>

            <p className="text-[11px] leading-relaxed text-zinc-500">
              Streams run independently on the server via FFmpeg. You can safely close this browser tab or disconnect without interrupting your broadcast.
            </p>
          </div>
        </section>
      </div>
    </div>
  );
}
