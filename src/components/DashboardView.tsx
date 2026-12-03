import { useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Eye,
  EyeOff,
  Film,
  ImagePlus,
  Lock,
  LogOut,
  Play,
  RefreshCw,
  Repeat,
  RotateCcw,
  RotateCw,
  Save,
  Square,
  Terminal,
  Trash2,
  UploadCloud,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { StreamConfigPatch, UploadProgressDetail } from '../hooks/useStreamSocket';
import { useLocalStorageState } from '../hooks/useLocalStorageState';
import type {
  StreamConfigPublic,
  StreamLogEntry,
  VerticalFitMode,
  VideoAsset,
  VideoQualityPreset,
  YouTubeBroadcastItem,
} from '../types/streaming';
import {
  computeElapsedSec,
  formatBytes,
  formatDuration,
  formatTimeOnly,
  formatTimestamp,
} from '../utils/format';
import { apiUrl } from '../utils/backendUrl';
import { getVideoPreviewUrl, isWebNativeVideo } from '../utils/preview';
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
  cpuCount?: number | null;
  isEphemeralPreview?: boolean;
  onOpenSettings?: () => void;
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
  onFetchYoutubeBroadcasts: (accessToken: string) => Promise<YouTubeBroadcastItem[]>;
  onPushYoutubeThumbnail: (
    streamId: string,
    accessToken: string,
    broadcastId: string,
    broadcastTitle?: string | null,
  ) => Promise<StreamConfigPublic>;
  onNotify: (kind: 'success' | 'error', text: string) => void;
}

export function DashboardView({
  streams,
  selectedStreamId,
  onSelectStream,
  videos,
  logsByStream,
  maxUploadBytes,
  cpuCount = null,
  isEphemeralPreview = false,
  onOpenSettings,
  onSaveConfig,
  onStartStream,
  onStopStream,
  onRestartStream,
  onClearLogs,
  onUploadVideo,
  onUploadStreamThumbnail,
  onDeleteStreamThumbnail,
  onFetchYoutubeBroadcasts,
  onPushYoutubeThumbnail,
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
  const [quality, setQuality] = useState<VideoQualityPreset>('1080p');
  const [verticalFitMode, setVerticalFitMode] = useState<VerticalFitMode>('blur');
  const [fps, setFps] = useState<30 | 60>(30);
  const [autoReconnect, setAutoReconnect] = useState(true);

  const [busyAction, setBusyAction] = useState<'save' | 'start' | 'stop' | 'restart' | 'thumb' | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [logFilter, setLogFilter] = useLocalStorageState<'all' | 'error'>(
    'loopcast_log_filter_v1',
    'all',
    (v): v is 'all' | 'error' => v === 'all' || v === 'error',
  );
  const [mutedPreview, setMutedPreview] = useLocalStorageState<boolean>(
    'loopcast_preview_muted_v1',
    true,
    (v): v is boolean => typeof v === 'boolean',
  );
  const [useTranscodePreview, setUseTranscodePreview] = useState(false);
  const [previewError, setPreviewError] = useState(false);
  const [sandboxNoticeDismissed, setSandboxNoticeDismissed] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [ytUser, setYtUser] = useState<User | null>(null);
  const [ytToken, setYtToken] = useState<string | null>(null);
  const [ytSignInBusy, setYtSignInBusy] = useState(false);
  const [ytBroadcasts, setYtBroadcasts] = useState<YouTubeBroadcastItem[]>([]);
  const [ytLoadingBroadcasts, setYtLoadingBroadcasts] = useState(false);
  const [ytBroadcastInput, setYtBroadcastInput] = useState('');
  const [ytError, setYtError] = useState<string | null>(null);
  const [ytSyncBusy, setYtSyncBusy] = useState(false);
  const [ytConfirmOpen, setYtConfirmOpen] = useState(false);

  const logsEndRef = useRef<HTMLDivElement | null>(null);
  const thumbInputRef = useRef<HTMLInputElement | null>(null);
  const authUnsubRef = useRef<(() => void) | null>(null);
  const fgVideoRef = useRef<HTMLVideoElement | null>(null);
  const bgVideoRef = useRef<HTMLVideoElement | null>(null);
  const didInitialLiveSeekRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      authUnsubRef.current?.();
      authUnsubRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!activeStream) return;
    let nextTitle = activeStream.title;
    let nextRtmpUrl = activeStream.rtmpUrl;
    let nextVideoId = activeStream.videoId ?? '';
    let nextLoop = activeStream.loop;
    let nextQuality = activeStream.quality;
    let nextFit = activeStream.verticalFitMode ?? 'blur';
    let nextFps = activeStream.fps;
    let nextAutoReconnect = activeStream.autoReconnect;
    let nextYtBroadcast = activeStream.youtubeBroadcastId ?? '';

    const streamIdle =
      activeStream.status === 'OFFLINE' || activeStream.status === 'ERROR';
    if (streamIdle) {
      try {
        const rawDraft = window.localStorage.getItem(`loopcast_stream_draft_${activeStream.id}`);
        if (rawDraft) {
          const draft = JSON.parse(rawDraft) as Partial<{
            baseUpdatedAt: string;
            title: string;
            rtmpUrl: string;
            videoId: string;
            loop: boolean;
            quality: VideoQualityPreset;
            verticalFitMode: VerticalFitMode;
            fps: 30 | 60;
            autoReconnect: boolean;
            ytBroadcastInput: string;
          }>;
          if (!draft.baseUpdatedAt || draft.baseUpdatedAt === activeStream.updatedAt) {
            if (typeof draft.title === 'string') nextTitle = draft.title;
            if (typeof draft.rtmpUrl === 'string') nextRtmpUrl = draft.rtmpUrl;
            if (typeof draft.videoId === 'string') nextVideoId = draft.videoId;
            if (typeof draft.loop === 'boolean') nextLoop = draft.loop;
            if (
              draft.quality === '2160p' ||
              draft.quality === '1440p' ||
              draft.quality === '1080p' ||
              draft.quality === '720p' ||
              draft.quality === '480p'
            ) {
              nextQuality = draft.quality;
            }
            if (
              draft.verticalFitMode === 'blur' ||
              draft.verticalFitMode === 'crop' ||
              draft.verticalFitMode === 'stretch'
            ) {
              nextFit = draft.verticalFitMode;
            }
            if (draft.fps === 30 || draft.fps === 60) nextFps = draft.fps;
            if (typeof draft.autoReconnect === 'boolean') nextAutoReconnect = draft.autoReconnect;
            if (typeof draft.ytBroadcastInput === 'string') nextYtBroadcast = draft.ytBroadcastInput;
          } else {
            window.localStorage.removeItem(`loopcast_stream_draft_${activeStream.id}`);
          }
        }
      } catch {
        // ignore malformed draft
      }
    }

    setTitle(nextTitle);
    setRtmpUrl(nextRtmpUrl);
    setVideoId(nextVideoId);
    setLoop(nextLoop);
    setQuality(nextQuality);
    setVerticalFitMode(nextFit);
    setFps(nextFps);
    setAutoReconnect(nextAutoReconnect);
    setYtBroadcastInput(nextYtBroadcast);
    setStreamKey('');
    setFormError(null);
    setYtError(null);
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

  // Persist unsaved edits locally so page refreshes or tab switches never lose form changes
  useEffect(() => {
    if (!activeStream) return;
    if (activeStream.status !== 'OFFLINE' && activeStream.status !== 'ERROR') return;
    const isDirty =
      title !== activeStream.title ||
      rtmpUrl !== activeStream.rtmpUrl ||
      videoId !== (activeStream.videoId ?? '') ||
      loop !== activeStream.loop ||
      quality !== activeStream.quality ||
      verticalFitMode !== (activeStream.verticalFitMode ?? 'blur') ||
      fps !== activeStream.fps ||
      autoReconnect !== activeStream.autoReconnect ||
      ytBroadcastInput !== (activeStream.youtubeBroadcastId ?? '');

    const key = `loopcast_stream_draft_${activeStream.id}`;
    try {
      if (isDirty) {
        window.localStorage.setItem(
          key,
          JSON.stringify({
            baseUpdatedAt: activeStream.updatedAt,
            title,
            rtmpUrl,
            videoId,
            loop,
            quality,
            verticalFitMode,
            fps,
            autoReconnect,
            ytBroadcastInput,
          }),
        );
      } else {
        window.localStorage.removeItem(key);
      }
    } catch {
      // ignore storage quota errors
    }
  }, [
    activeStream,
    title,
    rtmpUrl,
    videoId,
    loop,
    quality,
    verticalFitMode,
    fps,
    autoReconnect,
    ytBroadcastInput,
  ]);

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
    setUseTranscodePreview(false);
    setPreviewError(false);
    didInitialLiveSeekRef.current = null;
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
    ? apiUrl(`/api/streams/${activeStream.id}/thumbnail?v=${encodeURIComponent(activeStream.thumbnailUpdatedAt || '')}`)
    : selectedVideo?.thumbnailFilename
      ? apiUrl(`/api/videos/${selectedVideo.id}/thumbnail?v=${encodeURIComponent(selectedVideo.thumbnailUpdatedAt || '')}`)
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

  const targetDims =
    quality === '2160p'
      ? '2160×3840'
      : quality === '1440p'
        ? '1440×2560'
        : quality === '480p'
          ? '480×854'
          : quality === '720p'
            ? '720×1280'
            : '1080×1920';

  const buildPatch = (): StreamConfigPatch => {
    const patch: StreamConfigPatch = {
      title: title.trim() || activeStream.title,
      rtmpUrl: rtmpUrl.trim(),
      videoId: videoId || null,
      loop,
      quality,
      verticalFitMode,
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
      try {
        window.localStorage.removeItem(`loopcast_stream_draft_${activeStream.id}`);
      } catch {
        // ignore
      }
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
        try {
          window.localStorage.removeItem(`loopcast_stream_draft_${activeStream.id}`);
        } catch {
          // ignore
        }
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

  const loadYoutubeBroadcasts = async (tokenToUse: string) => {
    setYtLoadingBroadcasts(true);
    setYtError(null);
    try {
      const list = await onFetchYoutubeBroadcasts(tokenToUse);
      setYtBroadcasts(list);
      if (!ytBroadcastInput.trim() && list.length > 0) {
        setYtBroadcastInput(list[0].id);
      }
    } catch (err) {
      setYtError(err instanceof Error ? err.message : 'Failed to fetch YouTube Live broadcasts.');
    } finally {
      setYtLoadingBroadcasts(false);
    }
  };

  const handleYoutubeSignIn = async () => {
    setYtSignInBusy(true);
    setYtError(null);
    try {
      const ytAuth = await import('../lib/youtubeAuth');
      if (!authUnsubRef.current) {
        authUnsubRef.current = ytAuth.initYoutubeAuth(
          (user, token) => {
            setYtUser(user);
            setYtToken(token);
          },
          () => {
            setYtUser(null);
            setYtToken(null);
            setYtBroadcasts([]);
          },
        );
      }
      const { user, accessToken } = await ytAuth.signInWithYoutube();
      setYtUser(user);
      setYtToken(accessToken);
      onNotify('success', `Connected Google account (${user.email || user.displayName || 'YouTube'}).`);
      await loadYoutubeBroadcasts(accessToken);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google sign-in was cancelled or failed.';
      setYtError(msg);
      onNotify('error', msg);
    } finally {
      setYtSignInBusy(false);
    }
  };

  const handleYoutubeSignOut = async () => {
    const ytAuth = await import('../lib/youtubeAuth');
    await ytAuth.signOutYoutube();
    setYtUser(null);
    setYtToken(null);
    setYtBroadcasts([]);
    setYtError(null);
  };

  const matchedYoutubeBroadcast =
    ytBroadcasts.find((b) => b.id === ytBroadcastInput.trim()) ?? null;

  const handleConfirmPushToYoutube = async () => {
    if (!ytToken) {
      setYtConfirmOpen(false);
      setYtError('Your Google session expired. Please sign in with Google again.');
      return;
    }
    const targetId = ytBroadcastInput.trim();
    if (!targetId) {
      setYtConfirmOpen(false);
      setYtError('Select a YouTube broadcast or paste a YouTube Live URL / Video ID first.');
      return;
    }
    setYtSyncBusy(true);
    setYtError(null);
    try {
      await onPushYoutubeThumbnail(
        activeStream.id,
        ytToken,
        targetId,
        matchedYoutubeBroadcast?.title ?? activeStream.youtubeBroadcastTitle ?? null,
      );
      setYtConfirmOpen(false);
      onNotify('success', 'Thumbnail pushed to your YouTube Live broadcast.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update YouTube thumbnail.';
      setYtError(msg);
      onNotify('error', msg);
      setYtConfirmOpen(false);
    } finally {
      setYtSyncBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Shorts-Only Vertical Streaming Status Banner */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.08] overflow-hidden rounded-xl border border-white/[0.08] bg-[#111318]">
        <div className="px-4 py-3">
          <p className="text-[11px] font-medium tracking-wider text-zinc-500 uppercase">
            STREAM FORMAT
          </p>
          <p className="mt-0.5 font-mono text-xs font-semibold text-zinc-100">
            VERTICAL 9:16 ({targetDims})
          </p>
        </div>
        <div className="px-4 py-3">
          <p className="text-[11px] font-medium tracking-wider text-zinc-500 uppercase">
            DESTINATION
          </p>
          <p className="mt-0.5 font-mono text-xs font-semibold text-zinc-100">
            YOUTUBE VERTICAL LIVE
          </p>
        </div>
        <div className="px-4 py-3">
          <p className="text-[11px] font-medium tracking-wider text-zinc-500 uppercase">
            DISCOVERY
          </p>
          <p className="mt-0.5 font-mono text-xs font-semibold text-emerald-400">
            SHORTS LIVE FEED ELIGIBLE
          </p>
        </div>
        <div className="px-4 py-3">
          <p className="text-[11px] font-medium tracking-wider text-zinc-500 uppercase">
            STREAM STATUS
          </p>
          <div className="mt-0.5 flex items-center gap-2">
            <StatusIndicator status={activeStream.status} size="sm" />
            <span className="font-mono text-[11px] text-zinc-500">
              Single Stream · Dual Off
            </span>
          </div>
        </div>
      </section>

      {isEphemeralPreview && !sandboxNoticeDismissed && (
        <section className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-100">
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div className="space-y-0.5 min-w-0">
              <p className="font-semibold text-amber-100">
                Preview Sandbox Notice: ~7–9 Hour Container Lifetime
              </p>
              <p className="text-amber-200/85 leading-relaxed">
                This temporary preview environment automatically resets after ~7–9 hours and wipes uploaded files. For uninterrupted 24/7 live streaming beyond 9 hours, host the app on an always-on server (Fly.io, Railway, Render, or a VPS with persistent storage).
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
            {onOpenSettings && (
              <button
                type="button"
                onClick={onOpenSettings}
                className="rounded-md border border-amber-400/35 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-100 hover:bg-amber-500/25 whitespace-nowrap cursor-pointer"
              >
                Hosting Info
              </button>
            )}
            <button
              type="button"
              aria-label="Dismiss preview notice"
              onClick={() => setSandboxNoticeDismissed(true)}
              className="rounded-md p-1 text-amber-300/80 hover:bg-amber-500/20 hover:text-amber-100 cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </section>
      )}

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
                <span className="font-mono">
                  {targetDims} 9:16 · {verticalFitMode.toUpperCase()}
                </span>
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
                {selectedVideo &&
                  isRunning &&
                  typeof activeStream.telemetry?.playbackPositionSec === 'number' &&
                  isWebNativeVideo(selectedVideo) &&
                  !useTranscodePreview && (
                    <button
                      type="button"
                      onClick={() => {
                        const fg = fgVideoRef.current;
                        const bg = bgVideoRef.current;
                        const targetPos = activeStream.telemetry?.playbackPositionSec ?? 0;
                        if (fg && Number.isFinite(targetPos) && fg.readyState >= 1) {
                          fg.currentTime = targetPos;
                          if (bg && bg.readyState >= 1) {
                            bg.currentTime = targetPos;
                          }
                        }
                      }}
                      title="Jump preview player to current backend broadcast timestamp (never affects live stream)"
                      className="inline-flex items-center gap-1 rounded-md border border-white/[0.1] bg-white/[0.04] px-2 py-1 font-mono text-[11px] text-zinc-200 hover:bg-white/[0.08] cursor-pointer"
                    >
                      <RotateCw className="h-3 w-3" />
                      Sync ({formatDuration(activeStream.telemetry.playbackPositionSec)})
                    </button>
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

            <div className="flex items-center justify-center bg-[#08090C] px-4 py-5">
              <div className="relative aspect-[9/16] w-full max-w-[290px] sm:max-w-[310px] overflow-hidden rounded-2xl border border-white/[0.14] bg-black shadow-2xl">
                {selectedVideo && !previewError ? (
                  (() => {
                    const usingTranscode =
                      useTranscodePreview || !isWebNativeVideo(selectedVideo);
                    const previewSrc = getVideoPreviewUrl(selectedVideo, useTranscodePreview);
                    const syncBgVideo = () => {
                      const fg = fgVideoRef.current;
                      const bg = bgVideoRef.current;
                      if (!fg || !bg) return;
                      if (Math.abs(bg.currentTime - fg.currentTime) > 0.25) {
                        bg.currentTime = fg.currentTime;
                      }
                    };
                    const isHighResNative =
                      Math.max(selectedVideo.width, selectedVideo.height) > 1920;
                    const useVideoBlurBackdrop =
                      verticalFitMode === 'blur' && !usingTranscode && !isHighResNative && !isRunning;
                    return (
                      <>
                        {verticalFitMode === 'blur' &&
                          (useVideoBlurBackdrop ? (
                            <video
                              ref={bgVideoRef}
                              key={`bg-${selectedVideo.id}-native`}
                              src={previewSrc}
                              preload="metadata"
                              autoPlay={false}
                              loop={loop}
                              muted
                              playsInline
                              aria-hidden="true"
                              className="pointer-events-none absolute inset-0 h-full w-full scale-125 object-cover blur-xl opacity-75"
                            />
                          ) : effectiveThumbSrc ? (
                            <img
                              src={effectiveThumbSrc}
                              alt=""
                              aria-hidden="true"
                              className="pointer-events-none absolute inset-0 h-full w-full scale-125 object-cover blur-xl opacity-75"
                            />
                          ) : null)}
                        <video
                          ref={fgVideoRef}
                          key={`fg-${selectedVideo.id}-${usingTranscode ? 'transcode' : 'native'}`}
                          src={previewSrc}
                          poster={effectiveThumbSrc ?? undefined}
                          preload={isRunning ? 'none' : 'metadata'}
                          controls
                          autoPlay={false}
                          loop={loop}
                          muted={mutedPreview}
                          playsInline
                          onLoadedMetadata={() => {
                            const key = `${activeStream.id}:${selectedVideo.id}`;
                            const livePos =
                              activeStream.telemetry?.playbackPositionSec ??
                              activeStream.playbackPositionSec;
                            if (
                              isRunning &&
                              !usingTranscode &&
                              typeof livePos === 'number' &&
                              livePos > 1 &&
                              didInitialLiveSeekRef.current !== key &&
                              fgVideoRef.current
                            ) {
                              didInitialLiveSeekRef.current = key;
                              fgVideoRef.current.currentTime = livePos;
                              syncBgVideo();
                            }
                          }}
                          onPlay={() => {
                            syncBgVideo();
                            void bgVideoRef.current?.play().catch(() => {});
                          }}
                          onPause={() => {
                            bgVideoRef.current?.pause();
                          }}
                          onSeeked={syncBgVideo}
                          onError={() => {
                            if (!usingTranscode && !isWebNativeVideo(selectedVideo) && !isRunning) {
                              setUseTranscodePreview(true);
                            } else {
                              setPreviewError(true);
                            }
                          }}
                          className={`relative z-10 h-full w-full ${
                            verticalFitMode === 'crop'
                              ? 'object-cover'
                              : verticalFitMode === 'stretch'
                                ? 'object-fill'
                                : 'object-contain'
                          }`}
                        />
                        <div className="pointer-events-none absolute top-3 left-3 right-3 z-20 flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 rounded-md bg-black/75 px-2.5 py-1 backdrop-blur-sm border border-white/10 min-w-0">
                            <StatusIndicator status={activeStream.status} size="sm" />
                            <span className="text-xs text-zinc-200 font-medium truncate">
                              {selectedVideo.originalName}
                            </span>
                          </div>
                          <span className="shrink-0 rounded-md bg-black/75 px-2 py-1 font-mono text-[10px] text-zinc-300 border border-white/10">
                            9:16 · {targetDims}
                          </span>
                        </div>
                      </>
                    );
                  })()
                ) : (
                  <div className="relative flex h-full w-full flex-col items-center justify-center gap-2 p-6 text-center">
                    {effectiveThumbSrc && previewError && (
                      <img
                        src={effectiveThumbSrc}
                        alt={`${activeStream.title} poster`}
                        className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-20"
                      />
                    )}
                    <div className="relative z-10 flex flex-col items-center gap-2">
                      <Film className="h-9 w-9 text-zinc-500" />
                      <p className="text-sm font-medium text-zinc-200">
                        {previewError
                          ? 'Unable to load vertical preview'
                          : 'Vertical 9:16 Preview'}
                      </p>
                      <p className="max-w-[230px] text-xs text-zinc-400">
                        {previewError
                          ? 'The source file may still be processing or missing on disk.'
                          : `Select or upload a video to preview ${targetDims} Shorts framing before going live.`}
                      </p>
                      {previewError && (
                        <button
                          type="button"
                          onClick={() => {
                            setPreviewError(false);
                            setUseTranscodePreview(true);
                          }}
                          className="mt-1 inline-flex items-center gap-1.5 rounded-md border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-white/15 cursor-pointer"
                        >
                          <RotateCw className="h-3.5 w-3.5" />
                          Retry FFmpeg Preview
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Live FFmpeg Telemetry Strip */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.06] border-t border-white/[0.08] bg-white/[0.015]">
              <div className="px-4 py-2.5">
                <p className="text-xs text-zinc-500">Playback Position</p>
                <p className="font-mono text-sm font-medium text-zinc-200 tabular-nums">
                  {activeStream.telemetry &&
                  typeof activeStream.telemetry.playbackPositionSec === 'number'
                    ? `${formatDuration(activeStream.telemetry.playbackPositionSec)}${
                        selectedVideo?.durationSec
                          ? ` / ${formatDuration(selectedVideo.durationSec)}`
                          : ''
                      }`
                    : '—'}
                </p>
              </div>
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
                <p className="text-xs text-zinc-500">Playout Clock</p>
                <p className="font-mono text-sm font-medium text-zinc-200 tabular-nums">
                  {activeStream.telemetry
                    ? `Loop #${activeStream.telemetry.loopCount ?? 1} · ${activeStream.telemetry.speed}`
                    : '—'}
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
                        href={apiUrl(`/api/streams/${activeStream.id}/thumbnail?download=1`)}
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
                  Accepts JPG, PNG, or WebP up to 10 MB. Auto-converted to 1280×720 JPEG when synced to YouTube.
                </p>

                {/* YouTube Live Broadcast Direct Sync */}
                <div className="rounded-lg border border-white/[0.08] bg-[#0B0C10] p-3.5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-zinc-200">
                      Sync Cover Directly to YouTube Live
                    </span>
                    {activeStream.youtubeThumbSyncedAt && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-emerald-400">
                        <CheckCircle2 className="h-3 w-3" />
                        Synced {formatTimestamp(activeStream.youtubeThumbSyncedAt)}
                      </span>
                    )}
                  </div>

                  {!ytToken || !ytUser ? (
                    <div className="space-y-2.5">
                      <p className="text-[11px] leading-relaxed text-zinc-400">
                        YouTube&apos;s RTMP ingest only sends video and audio frames. Sign in with Google to push this thumbnail directly to your YouTube Live broadcast.
                      </p>
                      <button
                        type="button"
                        disabled={ytSignInBusy}
                        onClick={() => void handleYoutubeSignIn()}
                        className="gsi-material-button"
                      >
                        <div className="gsi-material-button-content-wrapper">
                          <div className="gsi-material-button-icon">
                            <svg
                              version="1.1"
                              xmlns="http://www.w3.org/2000/svg"
                              viewBox="0 0 48 48"
                              style={{ display: 'block' }}
                            >
                              <path
                                fill="#EA4335"
                                d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                              />
                              <path
                                fill="#4285F4"
                                d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                              />
                              <path
                                fill="#FBBC05"
                                d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                              />
                              <path
                                fill="#34A853"
                                d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                              />
                              <path fill="none" d="M0 0h48v48H0z" />
                            </svg>
                          </div>
                          <span className="gsi-material-button-contents">
                            {ytSignInBusy ? 'Connecting...' : 'Sign in with Google'}
                          </span>
                        </div>
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="truncate text-zinc-300">
                          Connected: <span className="font-medium text-zinc-100">{ytUser.email || ytUser.displayName}</span>
                        </span>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={ytLoadingBroadcasts}
                            onClick={() => void loadYoutubeBroadcasts(ytToken)}
                            className="inline-flex items-center gap-1 text-zinc-400 hover:text-zinc-200 cursor-pointer"
                          >
                            <RefreshCw className={`h-3 w-3 ${ytLoadingBroadcasts ? 'animate-spin' : ''}`} />
                            Refresh
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleYoutubeSignOut()}
                            className="inline-flex items-center gap-1 text-zinc-400 hover:text-red-300 cursor-pointer"
                          >
                            <LogOut className="h-3 w-3" />
                            Sign out
                          </button>
                        </div>
                      </div>

                      {ytBroadcasts.length > 0 && (
                        <div>
                          <label htmlFor="yt-broadcast-select" className="block text-[11px] text-zinc-400 mb-1">
                            Select YouTube Live Broadcast
                          </label>
                          <select
                            id="yt-broadcast-select"
                            value={matchedYoutubeBroadcast ? matchedYoutubeBroadcast.id : ''}
                            onChange={(e) => {
                              if (e.target.value) setYtBroadcastInput(e.target.value);
                            }}
                            className="w-full rounded-md border border-white/[0.1] bg-[#111318] px-2.5 py-1.5 text-xs text-zinc-100 focus:border-rose-500/60 focus:outline-none"
                          >
                            <option value="">Choose a broadcast from your channel...</option>
                            {ytBroadcasts.map((b) => (
                              <option key={b.id} value={b.id}>
                                [{b.lifeCycleStatus.toUpperCase()}] {b.title}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}

                      <div>
                        <label htmlFor="yt-broadcast-id" className="block text-[11px] text-zinc-400 mb-1">
                          Broadcast ID or YouTube Live URL
                        </label>
                        <input
                          id="yt-broadcast-id"
                          type="text"
                          value={ytBroadcastInput}
                          onChange={(e) => setYtBroadcastInput(e.target.value)}
                          placeholder="Paste https://youtube.com/live/... or 11-char ID"
                          className="w-full rounded-md border border-white/[0.1] bg-[#111318] px-2.5 py-1.5 font-mono text-xs text-zinc-100 placeholder-zinc-600 focus:border-rose-500/60 focus:outline-none"
                        />
                      </div>

                      <button
                        type="button"
                        disabled={!effectiveThumbSrc || !ytBroadcastInput.trim() || ytSyncBusy}
                        onClick={() => setYtConfirmOpen(true)}
                        className="flex w-full items-center justify-center gap-1.5 rounded-md bg-rose-600/90 px-3 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-45 cursor-pointer"
                      >
                        <UploadCloud className="h-3.5 w-3.5" />
                        {ytSyncBusy ? 'Updating YouTube Thumbnail...' : 'Push Thumbnail to YouTube'}
                      </button>
                    </div>
                  )}

                  {ytError && (
                    <p className="rounded border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-200">
                      {ytError}
                    </p>
                  )}
                </div>
              </div>
            </div>

            {/* Group 3: Vertical 9:16 Encoding & Fitting */}
            <div className="space-y-3.5 border-t border-white/[0.08] pt-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-semibold text-zinc-300">
                  3. Vertical 9:16 Fitting &amp; Shorts Encoding
                </p>
                <span className="font-mono text-[11px] text-zinc-400">Portrait Only</span>
              </div>

              <div>
                <p className="text-xs text-zinc-400 mb-2">Landscape-to-Portrait Fitting Mode</p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {[
                    {
                      id: 'blur' as VerticalFitMode,
                      label: 'Blurred BG',
                      hint: 'Fit full video + blur',
                    },
                    {
                      id: 'crop' as VerticalFitMode,
                      label: 'Crop to Fill',
                      hint: 'Fill 9:16 edge-to-edge',
                    },
                    {
                      id: 'stretch' as VerticalFitMode,
                      label: 'Stretch',
                      hint: 'Stretch to 9:16 frame',
                    },
                  ].map((mode) => {
                    const selected = verticalFitMode === mode.id;
                    return (
                      <button
                        key={mode.id}
                        type="button"
                        disabled={isRunning}
                        onClick={() => setVerticalFitMode(mode.id)}
                        className={`rounded-lg border px-3 py-2 text-left transition-colors cursor-pointer disabled:opacity-55 ${
                          selected
                            ? 'border-rose-500/70 bg-rose-500/15 text-zinc-100'
                            : 'border-white/[0.08] bg-[#0B0C10] text-zinc-400 hover:border-white/[0.16] hover:text-zinc-200'
                        }`}
                      >
                        <p className="text-xs font-semibold">{mode.label}</p>
                        <p className="text-[11px] text-zinc-500 mt-0.5">{mode.hint}</p>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="quality-preset" className="block text-xs text-zinc-400 mb-1.5">
                    Vertical Output Resolution
                  </label>
                  <select
                    id="quality-preset"
                    disabled={isRunning}
                    value={quality}
                    onChange={(e) => setQuality(e.target.value as VideoQualityPreset)}
                    className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 text-xs text-zinc-100 focus:border-rose-500/60 focus:outline-none disabled:opacity-60"
                  >
                    <option value="2160p">
                      2160 × 3840 Portrait (4K 9:16 · {fps === 60 ? '22000' : '16000'} kbps CBR)
                    </option>
                    <option value="1440p">
                      1440 × 2560 Portrait (2K 9:16 · {fps === 60 ? '12000' : '9000'} kbps CBR)
                    </option>
                    <option value="1080p">
                      1080 × 1920 Portrait (1080p 9:16 · {fps === 60 ? '7500' : '6000'} kbps CBR)
                    </option>
                    <option value="720p">
                      720 × 1280 Portrait (720p 9:16 · {fps === 60 ? '5500' : '4000'} kbps CBR)
                    </option>
                    <option value="480p">
                      480 × 854 Portrait (480p 9:16 · {fps === 60 ? '3000' : '2500'} kbps CBR)
                    </option>
                  </select>
                </div>

                <div>
                  <label htmlFor="fps-select" className="block text-xs text-zinc-400 mb-1.5">
                    Target Frame Rate
                  </label>
                  <select
                    id="fps-select"
                    disabled={isRunning}
                    value={fps}
                    onChange={(e) => setFps(Number(e.target.value) === 60 ? 60 : 30)}
                    className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 text-xs text-zinc-100 focus:border-rose-500/60 focus:outline-none disabled:opacity-60"
                  >
                    <option value={30}>30 FPS (Standard 24/7)</option>
                    <option value={60}>60 FPS (Smooth Motion)</option>
                  </select>
                </div>
              </div>

              <p className="text-[11px] text-zinc-500">
                Single vertical RTMP stream only. Horizontal 16:9 output and YouTube Dual Streaming are disabled for Shorts Live Feed eligibility.
              </p>

              {cpuCount !== null &&
                cpuCount <= 2 &&
                (quality === '2160p' ||
                  quality === '1440p' ||
                  (quality === '1080p' && fps === 60) ||
                  (selectedVideo !== null && Math.max(selectedVideo.width, selectedVideo.height) > 1920)) && (
                  <div className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-200">
                    <span className="font-semibold text-amber-100">{cpuCount}-vCPU Server Protection: </span>
                    To prevent 3-second YouTube buffering and auto-disconnects, 2K/4K input decoding automatically scales software transcodes to{' '}
                    <span className="font-mono text-amber-100">720×1280 @ 30 FPS (4000k CBR)</span>, while standard 1080p sources cap at{' '}
                    <span className="font-mono text-amber-100">1080×1920 @ 30 FPS (6000k CBR)</span>. Native 9:16 H.264/AAC MP4 files with ≤4s keyframes and matched audio stream at full {targetDims} · {fps} FPS via zero-CPU passthrough.
                  </div>
                )}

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

      {/* Confirmation Modal for Updating YouTube Live Broadcast Thumbnail */}
      {ytConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md overflow-hidden rounded-xl border border-white/[0.1] bg-[#141720] p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-white/[0.08] pb-3">
              <h3 className="font-display text-base font-semibold text-zinc-100">
                Update YouTube Live Thumbnail?
              </h3>
              <button
                type="button"
                onClick={() => setYtConfirmOpen(false)}
                className="rounded-md p-1 text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {effectiveThumbSrc && (
              <ThumbnailFrame
                src={effectiveThumbSrc}
                alt="Thumbnail to push to YouTube"
                className="aspect-video w-full rounded-lg"
                iconClassName="h-6 w-6 text-zinc-600"
              />
            )}

            <div className="space-y-1.5 text-xs text-zinc-300">
              <p>
                This will overwrite the cover thumbnail on your YouTube broadcast:
              </p>
              <div className="rounded-lg border border-white/[0.08] bg-[#0B0C10] px-3 py-2">
                <p className="font-medium text-zinc-100 truncate">
                  {matchedYoutubeBroadcast?.title || activeStream.youtubeBroadcastTitle || 'YouTube Live Broadcast'}
                </p>
                <p className="font-mono text-[11px] text-zinc-400 truncate">
                  ID: {ytBroadcastInput.trim()}
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={ytSyncBusy}
                onClick={() => setYtConfirmOpen(false)}
                className="rounded-lg border border-white/[0.1] px-3.5 py-2 text-xs font-medium text-zinc-300 hover:bg-white/[0.06] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={ytSyncBusy}
                onClick={() => void handleConfirmPushToYoutube()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50 cursor-pointer"
              >
                <UploadCloud className="h-3.5 w-3.5" />
                {ytSyncBusy ? 'Updating YouTube...' : 'Confirm & Update Thumbnail'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
