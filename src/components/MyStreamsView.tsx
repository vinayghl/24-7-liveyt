import { useEffect, useState } from 'react';
import { ExternalLink, Play, Plus, Repeat, RotateCw, Square, Trash2, X } from 'lucide-react';
import type { CreateStreamPayload } from '../hooks/useStreamSocket';
import type {
  StreamConfigPublic,
  VerticalFitMode,
  VideoAsset,
  VideoQualityPreset,
} from '../types/streaming';
import { apiUrl } from '../utils/backendUrl';
import { computeElapsedSec, formatDuration } from '../utils/format';
import { StatusIndicator } from './StatusIndicator';
import { ThumbnailFrame } from './ThumbnailFrame';

interface MyStreamsViewProps {
  streams: StreamConfigPublic[];
  videos: VideoAsset[];
  defaultRtmpUrl: string;
  onCreateStream: (payload: CreateStreamPayload) => Promise<StreamConfigPublic>;
  onDeleteStream: (id: string) => Promise<void>;
  onStartStream: (id: string) => Promise<StreamConfigPublic>;
  onStopStream: (id: string) => Promise<StreamConfigPublic>;
  onRestartStream: (id: string) => Promise<StreamConfigPublic>;
  onOpenInDashboard: (id: string) => void;
  onNotify: (kind: 'success' | 'error', text: string) => void;
}

export function MyStreamsView({
  streams,
  videos,
  defaultRtmpUrl,
  onCreateStream,
  onDeleteStream,
  onStartStream,
  onStopStream,
  onRestartStream,
  onOpenInDashboard,
  onNotify,
}: MyStreamsViewProps) {
  const [showCreate, setShowCreate] = useState(false);
  const [title, setTitle] = useState('');
  const [rtmpUrl, setRtmpUrl] = useState(defaultRtmpUrl);
  const [streamKey, setStreamKey] = useState('');
  const [videoId, setVideoId] = useState('');
  const [quality, setQuality] = useState<VideoQualityPreset>('1080p');
  const [verticalFitMode, setVerticalFitMode] = useState<VerticalFitMode>('blur');
  const [fps, setFps] = useState<30 | 60>(30);
  const [loop, setLoop] = useState(true);
  const [autoReconnect, setAutoReconnect] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const created = await onCreateStream({
        title: title.trim() || `Stream Channel ${streams.length + 1}`,
        rtmpUrl: rtmpUrl.trim(),
        streamKey: streamKey.trim() || undefined,
        videoId: videoId || null,
        loop,
        quality,
        verticalFitMode,
        fps,
        autoReconnect,
      });
      setShowCreate(false);
      setTitle('');
      setStreamKey('');
      setVideoId('');
      onNotify('success', `Created stream channel "${created.title}".`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to create stream.');
    } finally {
      setSubmitting(false);
    }
  };

  const runAction = async (id: string, fn: () => Promise<unknown>, successMsg: string) => {
    setBusyId(id);
    try {
      await fn();
      onNotify('success', successMsg);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Action failed.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-xl font-semibold text-zinc-100">My Streams</h2>
          <p className="text-sm text-zinc-400">
            Manage independent 24/7 YouTube Live channels running on dedicated FFmpeg workers.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            setRtmpUrl(defaultRtmpUrl);
            setShowCreate(true);
          }}
          className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-rose-500 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="h-4 w-4" />
          New Stream Channel
        </button>
      </div>

      {/* Streams Table */}
      <div className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#111318]">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-white/[0.08] bg-white/[0.02] text-xs font-medium text-zinc-400">
              <tr>
                <th className="px-4 py-3">Channel</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Video Source</th>
                <th className="px-4 py-3">Profile</th>
                <th className="px-4 py-3 text-right">Uptime</th>
                <th className="px-4 py-3 text-right">Controls</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {streams.map((stream) => {
                const video = videos.find((v) => v.id === stream.videoId);
                const isActive =
                  stream.status === 'LIVE' ||
                  stream.status === 'CONNECTING' ||
                  stream.status === 'RECONNECTING';
                const uptime = isActive ? computeElapsedSec(stream.startedAt, nowMs) : 0;
                const thumbSrc = stream.thumbnailFilename
                  ? apiUrl(`/api/streams/${stream.id}/thumbnail?v=${encodeURIComponent(stream.thumbnailUpdatedAt || '')}`)
                  : video?.thumbnailFilename
                    ? apiUrl(`/api/videos/${video.id}/thumbnail?v=${encodeURIComponent(video.thumbnailUpdatedAt || '')}`)
                    : null;

                return (
                  <tr key={stream.id} className="hover:bg-white/[0.02] transition-colors">
                    <td className="px-4 py-3.5">
                      <div className="flex items-center gap-3">
                        <ThumbnailFrame
                          src={thumbSrc}
                          alt={stream.title}
                          className="h-11 w-20 shrink-0 rounded-md"
                          iconClassName="h-4 w-4 text-zinc-600"
                        />
                        <div className="min-w-0">
                          <div className="font-medium text-zinc-100 truncate">{stream.title}</div>
                          <div className="text-xs text-zinc-500 font-mono mt-0.5">
                            {stream.hasStreamKey ? stream.maskedStreamKey : 'No stream key'}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3.5">
                      <StatusIndicator status={stream.status} size="sm" />
                      {stream.lastError && stream.status === 'ERROR' && (
                        <p
                          className="mt-1 max-w-[220px] truncate text-[11px] text-red-400"
                          title={stream.lastError}
                        >
                          {stream.lastError}
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3.5">
                      <div className="max-w-[220px] truncate text-xs text-zinc-200">
                        {video ? video.originalName : 'Unassigned'}
                      </div>
                      <div className="flex items-center gap-1.5 text-[11px] text-zinc-500 mt-0.5">
                        <Repeat className="h-3 w-3" />
                        {stream.loop ? '24/7 Loop' : 'Play once'}
                      </div>
                    </td>
                    <td className="px-4 py-3.5 font-mono text-xs text-zinc-300 whitespace-nowrap">
                      {stream.quality === '2160p'
                        ? '2160×3840 (4K)'
                        : stream.quality === '1440p'
                          ? '1440×2560 (2K)'
                          : stream.quality === '480p'
                            ? '480×854'
                            : stream.quality === '720p'
                              ? '720×1280'
                              : '1080×1920'}{' '}
                      9:16 · {(stream.verticalFitMode ?? 'blur').toUpperCase()} · {stream.fps} FPS
                    </td>
                    <td className="px-4 py-3.5 text-right font-mono text-xs text-zinc-200 tabular-nums whitespace-nowrap">
                      {isActive ? formatDuration(uptime) : '—'}
                    </td>
                    <td className="px-4 py-3.5">
                      <div className="flex items-center justify-end gap-2">
                        {!isActive ? (
                          <button
                            type="button"
                            disabled={busyId === stream.id}
                            onClick={() =>
                              void runAction(
                                stream.id,
                                () => onStartStream(stream.id),
                                `Started "${stream.title}".`,
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-md bg-rose-600/90 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-rose-500 disabled:opacity-50 cursor-pointer"
                          >
                            <Play className="h-3 w-3 fill-current" />
                            Start
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              disabled={busyId === stream.id}
                              onClick={() =>
                                void runAction(
                                  stream.id,
                                  () => onRestartStream(stream.id),
                                  `Restarted "${stream.title}".`,
                                )
                              }
                              title="Restart broadcast"
                              className="inline-flex items-center gap-1 rounded-md border border-white/[0.1] bg-white/[0.04] px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-white/[0.1] disabled:opacity-50 cursor-pointer"
                            >
                              <RotateCw className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              disabled={busyId === stream.id}
                              onClick={() =>
                                void runAction(
                                  stream.id,
                                  () => onStopStream(stream.id),
                                  `Stopped "${stream.title}".`,
                                )
                              }
                              className="inline-flex items-center gap-1 rounded-md border border-red-500/35 bg-red-500/15 px-2.5 py-1.5 text-xs font-medium text-red-200 hover:bg-red-500/25 disabled:opacity-50 cursor-pointer"
                            >
                              <Square className="h-3 w-3 fill-current" />
                              Stop
                            </button>
                          </>
                        )}

                        <button
                          type="button"
                          onClick={() => onOpenInDashboard(stream.id)}
                          title="Configure in Dashboard"
                          className="inline-flex items-center gap-1 rounded-md border border-white/[0.1] bg-white/[0.04] px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-white/[0.1] cursor-pointer"
                        >
                          <ExternalLink className="h-3 w-3" />
                          Console
                        </button>

                        {streams.length > 1 && (
                          <button
                            type="button"
                            disabled={isActive || busyId === stream.id}
                            onClick={() =>
                              void runAction(
                                stream.id,
                                () => onDeleteStream(stream.id),
                                `Deleted "${stream.title}".`,
                              )
                            }
                            title={isActive ? 'Stop stream before deleting' : 'Delete channel'}
                            className="inline-flex items-center rounded-md border border-white/[0.08] p-1.5 text-zinc-400 hover:border-red-500/30 hover:text-red-300 disabled:opacity-40 cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Create Stream Modal */}
      {showCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
          <div className="w-full max-w-lg rounded-xl border border-white/[0.1] bg-[#141720] p-6">
            <div className="flex items-center justify-between border-b border-white/[0.08] pb-3">
              <h3 className="font-display text-base font-semibold text-zinc-100">
                Create New Stream Channel
              </h3>
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                className="rounded-md p-1 text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleCreate(e)} className="mt-4 space-y-4">
              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                  Channel Title
                </label>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. Ambient Rain 24/7"
                  className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 text-sm text-zinc-100 focus:border-rose-500/60 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                  YouTube Ingest URL (RTMPS Recommended)
                </label>
                <input
                  type="text"
                  required
                  value={rtmpUrl}
                  onChange={(e) => setRtmpUrl(e.target.value)}
                  className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 font-mono text-xs text-zinc-100 focus:border-rose-500/60 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                  YouTube Stream Key <span className="text-zinc-500">(encrypted on server)</span>
                </label>
                <input
                  type="password"
                  value={streamKey}
                  onChange={(e) => setStreamKey(e.target.value)}
                  placeholder="Optional now, required before starting"
                  className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 font-mono text-xs text-zinc-100 focus:border-rose-500/60 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                  Video Source
                </label>
                <select
                  value={videoId}
                  onChange={(e) => setVideoId(e.target.value)}
                  className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 text-sm text-zinc-100 focus:border-rose-500/60 focus:outline-none"
                >
                  <option value="">Select later</option>
                  {videos.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.originalName}
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                    Vertical Output
                  </label>
                  <select
                    value={quality}
                    onChange={(e) => setQuality(e.target.value as VideoQualityPreset)}
                    className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 text-xs text-zinc-100"
                  >
                    <option value="2160p">2160×3840 (4K 9:16)</option>
                    <option value="1440p">1440×2560 (2K 9:16)</option>
                    <option value="1080p">1080×1920 (9:16 HD)</option>
                    <option value="720p">720×1280 (9:16)</option>
                    <option value="480p">480×854 (9:16 Eco)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                    Portrait Fit
                  </label>
                  <select
                    value={verticalFitMode}
                    onChange={(e) => setVerticalFitMode(e.target.value as VerticalFitMode)}
                    className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 text-xs text-zinc-100"
                  >
                    <option value="blur">Blurred Background</option>
                    <option value="crop">Crop to Fill</option>
                    <option value="stretch">Stretch to Fill</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                    FPS
                  </label>
                  <select
                    value={fps}
                    onChange={(e) => setFps(Number(e.target.value) === 60 ? 60 : 30)}
                    className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 text-xs text-zinc-100"
                  >
                    <option value={30}>30 FPS</option>
                    <option value={60}>60 FPS</option>
                  </select>
                </div>
              </div>

              <div className="flex items-center gap-6 pt-1">
                <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={loop}
                    onChange={(e) => setLoop(e.target.checked)}
                    className="h-4 w-4 accent-rose-600"
                  />
                  Loop Indefinitely
                </label>
                <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoReconnect}
                    onChange={(e) => setAutoReconnect(e.target.checked)}
                    className="h-4 w-4 accent-rose-600"
                  />
                  Auto-Reconnect
                </label>
              </div>

              <div className="flex items-center justify-end gap-3 border-t border-white/[0.08] pt-4">
                <button
                  type="button"
                  onClick={() => setShowCreate(false)}
                  className="rounded-lg border border-white/[0.1] px-4 py-2 text-xs font-medium text-zinc-300 hover:bg-white/[0.06] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50 cursor-pointer"
                >
                  {submitting ? 'Creating...' : 'Create Channel'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
