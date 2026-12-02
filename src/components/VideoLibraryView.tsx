import { useRef, useState } from 'react';
import {
  Camera,
  Check,
  Download,
  Film,
  ImagePlus,
  LayoutGrid,
  List,
  Play,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { UploadProgressDetail } from '../hooks/useStreamSocket';
import type { StreamConfigPublic, VideoAsset } from '../types/streaming';
import { apiUrl } from '../utils/backendUrl';
import { formatBytes, formatDuration, formatTimestamp } from '../utils/format';
import { getVideoPreviewUrl, isWebNativeVideo } from '../utils/preview';
import { ThumbnailFrame } from './ThumbnailFrame';
import { VideoUploader } from './VideoUploader';

interface VideoLibraryViewProps {
  videos: VideoAsset[];
  streams: StreamConfigPublic[];
  selectedStreamId: string;
  storageUsedBytes: number;
  storageLimitBytes: number;
  maxUploadBytes: number;
  onUploadVideo: (
    file: File,
    onProgress: (pct: number, detail?: UploadProgressDetail) => void,
    signal?: AbortSignal,
  ) => Promise<VideoAsset>;
  onDeleteVideo: (videoId: string) => Promise<void>;
  onSelectForStream: (streamId: string, videoId: string) => Promise<void>;
  onUploadVideoThumbnail: (videoId: string, file: File) => Promise<VideoAsset>;
  onCaptureVideoThumbnail: (videoId: string, timestampSec: number) => Promise<VideoAsset>;
  onNotify: (kind: 'success' | 'error', text: string) => void;
}

export function VideoLibraryView({
  videos,
  streams,
  selectedStreamId,
  storageUsedBytes,
  storageLimitBytes,
  maxUploadBytes,
  onUploadVideo,
  onDeleteVideo,
  onSelectForStream,
  onUploadVideoThumbnail,
  onCaptureVideoThumbnail,
  onNotify,
}: VideoLibraryViewProps) {
  const [query, setQuery] = useState('');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [previewVideo, setPreviewVideo] = useState<VideoAsset | null>(null);
  const [previewUseTranscode, setPreviewUseTranscode] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [thumbModalVideoId, setThumbModalVideoId] = useState<string | null>(null);
  const [captureSec, setCaptureSec] = useState(1);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [thumbBusy, setThumbBusy] = useState(false);

  const thumbFileRef = useRef<HTMLInputElement | null>(null);

  const activeStream = streams.find((s) => s.id === selectedStreamId) ?? streams[0] ?? null;
  const thumbModalVideo = videos.find((v) => v.id === thumbModalVideoId) ?? null;

  const filteredVideos = videos.filter((v) =>
    v.originalName.toLowerCase().includes(query.trim().toLowerCase()),
  );

  const usagePct =
    storageLimitBytes > 0 ? Math.min(100, Math.round((storageUsedBytes / storageLimitBytes) * 100)) : 0;

  const handleDelete = async (video: VideoAsset) => {
    setBusyId(video.id);
    try {
      await onDeleteVideo(video.id);
      onNotify('success', `Deleted "${video.originalName}" from server storage.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to delete video.');
    } finally {
      setBusyId(null);
    }
  };

  const handleAssign = async (video: VideoAsset) => {
    if (!activeStream) return;
    setBusyId(video.id);
    try {
      await onSelectForStream(activeStream.id, video.id);
      onNotify('success', `Assigned "${video.originalName}" to ${activeStream.title}.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to assign video.');
    } finally {
      setBusyId(null);
    }
  };

  const openThumbEditor = (video: VideoAsset) => {
    setThumbModalVideoId(video.id);
    setCaptureSec(video.durationSec > 4 ? Math.min(3, Math.round(video.durationSec * 0.1)) : 0);
  };

  const handleCaptureFrame = async () => {
    if (!thumbModalVideo) return;
    setThumbBusy(true);
    try {
      await onCaptureVideoThumbnail(thumbModalVideo.id, captureSec);
      onNotify('success', `Captured thumbnail frame at ${formatDuration(captureSec)}.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to capture video frame.');
    } finally {
      setThumbBusy(false);
    }
  };

  const handleCustomThumbUpload = async (file: File | undefined) => {
    if (!file || !thumbModalVideo) return;
    setThumbBusy(true);
    try {
      await onUploadVideoThumbnail(thumbModalVideo.id, file);
      onNotify('success', 'Uploaded custom thumbnail.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to upload thumbnail.');
    } finally {
      setThumbBusy(false);
      if (thumbFileRef.current) thumbFileRef.current.value = '';
    }
  };

  const getVideoThumbSrc = (video: VideoAsset) =>
    video.thumbnailFilename
      ? apiUrl(`/api/videos/${video.id}/thumbnail?v=${encodeURIComponent(video.thumbnailUpdatedAt || '')}`)
      : null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="font-display text-xl font-semibold text-zinc-100">Video Library</h2>
          <p className="text-sm text-zinc-400">
            Upload MP4, MOV, or MKV broadcast sources and customize 16:9 thumbnails.
          </p>
        </div>

        <div className="w-full sm:w-64 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>Server Storage</span>
            <span className="font-mono text-zinc-200 tabular-nums">
              {formatBytes(storageUsedBytes)} / {formatBytes(storageLimitBytes)}
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
            <div
              className={`h-full transition-[width] ${usagePct > 85 ? 'bg-amber-500' : 'bg-rose-500'}`}
              style={{ width: `${usagePct}%` }}
            />
          </div>
        </div>
      </div>

      {/* Upload Dropzone */}
      <VideoUploader
        maxUploadBytes={maxUploadBytes}
        onUpload={onUploadVideo}
        onUploaded={(v) => onNotify('success', `Uploaded ${v.originalName} and generated thumbnail.`)}
      />

      {/* Library Container */}
      <div className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#111318]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] px-4 py-3">
          <span className="text-xs font-medium text-zinc-300">
            Uploaded Videos ({filteredVideos.length})
          </span>

          <div className="flex items-center gap-2.5 w-full sm:w-auto">
            <div className="relative flex-1 sm:w-64">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search videos..."
                className="w-full rounded-md border border-white/[0.08] bg-[#0B0C10] py-1.5 pl-8 pr-3 text-xs text-zinc-100 placeholder-zinc-500 focus:border-rose-500/60 focus:outline-none"
              />
            </div>

            <div className="flex items-center rounded-md border border-white/[0.08] bg-[#0B0C10] p-0.5 shrink-0">
              <button
                type="button"
                aria-label="Grid view"
                onClick={() => setViewMode('grid')}
                className={`rounded p-1.5 transition-colors cursor-pointer ${
                  viewMode === 'grid'
                    ? 'bg-white/[0.1] text-zinc-100'
                    : 'text-zinc-500 hover:text-zinc-300'
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label="List view"
                onClick={() => setViewMode('list')}
                className={`rounded p-1.5 transition-colors cursor-pointer ${
                  viewMode === 'list'
                    ? 'bg-white/[0.1] text-zinc-100'
                    : 'text-zinc-500 hover:text-zinc-300'
                }`}
              >
                <List className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>

        {filteredVideos.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 px-4 text-center">
            <Film className="h-8 w-8 text-zinc-600" />
            <p className="text-sm font-medium text-zinc-300">
              {videos.length === 0 ? 'Your video library is empty' : 'No matching videos found'}
            </p>
            <p className="text-xs text-zinc-500">
              {videos.length === 0
                ? 'Upload an MP4, MOV, or MKV file above to start broadcasting 24/7.'
                : 'Try adjusting your search query.'}
            </p>
          </div>
        ) : viewMode === 'grid' ? (
          <div className="grid grid-cols-1 gap-5 p-4 sm:grid-cols-2 xl:grid-cols-3">
            {filteredVideos.map((video) => {
              const isAssigned = activeStream?.videoId === video.id;
              const liveUsing = streams.some(
                (s) =>
                  s.videoId === video.id &&
                  (s.status === 'LIVE' || s.status === 'CONNECTING' || s.status === 'RECONNECTING'),
              );
              const thumbSrc = getVideoThumbSrc(video);

              return (
                <article
                  key={video.id}
                  className="flex flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-[#0B0C10]"
                >
                  <div className="relative aspect-video w-full bg-black">
                    <ThumbnailFrame
                      src={thumbSrc}
                      alt={`${video.originalName} thumbnail`}
                      className="h-full w-full border-0"
                      iconClassName="h-8 w-8 text-zinc-700"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setPreviewUseTranscode(false);
                        setPreviewFailed(false);
                        setPreviewVideo(video);
                      }}
                      aria-label={`Play ${video.originalName}`}
                      className="absolute inset-0 flex items-center justify-center bg-black/0 transition-colors hover:bg-black/40 group cursor-pointer"
                    >
                      <span className="flex h-10 w-10 items-center justify-center rounded-full bg-black/75 text-white opacity-0 transition-opacity group-hover:opacity-100 border border-white/15">
                        <Play className="h-4 w-4 fill-current ml-0.5" />
                      </span>
                    </button>
                    <span className="pointer-events-none absolute bottom-2 right-2 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[11px] font-medium text-zinc-100 tabular-nums">
                      {formatDuration(video.durationSec)}
                    </span>
                  </div>

                  <div className="flex flex-1 flex-col justify-between gap-3 p-4">
                    <div className="space-y-1 min-w-0">
                      <h3
                        className="truncate font-display text-sm font-semibold text-zinc-100"
                        title={video.originalName}
                      >
                        {video.originalName}
                      </h3>
                      <p className="text-xs text-zinc-400">
                        {video.width}×{video.height} · {formatBytes(video.sizeBytes)} ·{' '}
                        {video.videoCodec.toUpperCase()}
                      </p>
                      <p className="text-[11px] text-zinc-500">
                        {video.hasAudio ? `Audio ${video.audioCodec}` : 'Silent (Auto AAC)'} ·{' '}
                        {formatTimestamp(video.uploadedAt)}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-3">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => openThumbEditor(video)}
                          className="inline-flex items-center gap-1 rounded-md border border-white/[0.1] bg-white/[0.04] px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-white/[0.1] whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Camera className="h-3 w-3" />
                          Thumbnail
                        </button>
                        <button
                          type="button"
                          disabled={liveUsing || busyId === video.id}
                          onClick={() => void handleDelete(video)}
                          title={
                            liveUsing ? 'Cannot delete while broadcasting live' : 'Delete video'
                          }
                          className="inline-flex items-center rounded-md border border-white/[0.08] p-1.5 text-zinc-400 hover:border-red-500/30 hover:text-red-300 disabled:opacity-35 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      {activeStream && (
                        <button
                          type="button"
                          disabled={isAssigned || busyId === video.id}
                          onClick={() => void handleAssign(video)}
                          className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            isAssigned
                              ? 'border border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                              : 'bg-rose-600/90 text-white hover:bg-rose-500'
                          } disabled:opacity-70`}
                        >
                          {isAssigned ? (
                            <>
                              <Check className="h-3 w-3" />
                              Selected
                            </>
                          ) : (
                            'Use for Stream'
                          )}
                        </button>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-white/[0.08] bg-white/[0.02] text-xs font-medium text-zinc-400">
                <tr>
                  <th className="px-4 py-3">Video</th>
                  <th className="px-4 py-3">Format & Codec</th>
                  <th className="px-4 py-3 text-right">Duration</th>
                  <th className="px-4 py-3 text-right">Size</th>
                  <th className="px-4 py-3">Uploaded</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06]">
                {filteredVideos.map((video) => {
                  const isAssigned = activeStream?.videoId === video.id;
                  const liveUsing = streams.some(
                    (s) =>
                      s.videoId === video.id &&
                      (s.status === 'LIVE' || s.status === 'CONNECTING' || s.status === 'RECONNECTING'),
                  );

                  return (
                    <tr key={video.id} className="hover:bg-white/[0.02] transition-colors">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-3">
                          <ThumbnailFrame
                            src={getVideoThumbSrc(video)}
                            alt={video.originalName}
                            className="h-11 w-20 shrink-0 rounded-md"
                            iconClassName="h-4 w-4 text-zinc-600"
                          />
                          <div className="min-w-0">
                            <div
                              className="max-w-[220px] truncate font-medium text-zinc-100"
                              title={video.originalName}
                            >
                              {video.originalName}
                            </div>
                            <div className="text-xs text-zinc-500 mt-0.5">
                              {video.width}×{video.height} · {video.fps} fps ·{' '}
                              {video.hasAudio ? `Audio (${video.audioCodec})` : 'Silent'}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-zinc-300 whitespace-nowrap">
                        {video.videoCodec.toUpperCase()} · {video.bitrateKbps} kbps
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs text-zinc-200 tabular-nums whitespace-nowrap">
                        {formatDuration(video.durationSec)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs text-zinc-200 tabular-nums whitespace-nowrap">
                        {formatBytes(video.sizeBytes)}
                      </td>
                      <td className="px-4 py-3 text-xs text-zinc-400 whitespace-nowrap">
                        {formatTimestamp(video.uploadedAt)}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => openThumbEditor(video)}
                            className="inline-flex items-center gap-1 rounded-md border border-white/[0.1] bg-white/[0.04] px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-white/[0.1] cursor-pointer"
                          >
                            <Camera className="h-3 w-3" />
                            Thumbnail
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              setPreviewUseTranscode(false);
                              setPreviewFailed(false);
                              setPreviewVideo(video);
                            }}
                            className="inline-flex items-center gap-1 rounded-md border border-white/[0.1] bg-white/[0.04] px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-white/[0.1] cursor-pointer"
                          >
                            <Play className="h-3 w-3" />
                            Preview
                          </button>

                          {activeStream && (
                            <button
                              type="button"
                              disabled={isAssigned || busyId === video.id}
                              onClick={() => void handleAssign(video)}
                              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                                isAssigned
                                  ? 'border border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                                  : 'bg-rose-600/90 text-white hover:bg-rose-500'
                              } disabled:opacity-70`}
                            >
                              {isAssigned ? (
                                <>
                                  <Check className="h-3 w-3" />
                                  Selected
                                </>
                              ) : (
                                'Select'
                              )}
                            </button>
                          )}

                          <button
                            type="button"
                            disabled={liveUsing || busyId === video.id}
                            onClick={() => void handleDelete(video)}
                            title={
                              liveUsing ? 'Cannot delete while broadcasting live' : 'Delete video'
                            }
                            className="inline-flex items-center rounded-md border border-white/[0.08] p-1.5 text-zinc-400 hover:border-red-500/30 hover:text-red-300 disabled:opacity-35 cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Video Preview Modal */}
      {previewVideo && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="w-full max-w-3xl overflow-hidden rounded-xl border border-white/[0.1] bg-[#141720]">
            <div className="flex items-center justify-between border-b border-white/[0.08] px-4 py-3">
              <div className="min-w-0">
                <h3 className="truncate font-display text-sm font-semibold text-zinc-100">
                  {previewVideo.originalName}
                </h3>
                <p className="text-xs text-zinc-400">
                  {previewVideo.width}×{previewVideo.height} ·{' '}
                  {formatDuration(previewVideo.durationSec)} · {formatBytes(previewVideo.sizeBytes)}
                  {(previewUseTranscode || !isWebNativeVideo(previewVideo)) && ' · Web Transcode'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPreviewVideo(null)}
                className="rounded-md p-1.5 text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="aspect-video w-full bg-black">
              {!previewFailed ? (
                <video
                  key={`${previewVideo.id}-${
                    previewUseTranscode || !isWebNativeVideo(previewVideo) ? 'transcode' : 'native'
                  }`}
                  src={getVideoPreviewUrl(previewVideo, previewUseTranscode)}
                  poster={getVideoThumbSrc(previewVideo) ?? undefined}
                  controls
                  autoPlay
                  loop
                  playsInline
                  onError={() => {
                    const anyStreamActive = streams.some(
                      (s) =>
                        s.status === 'LIVE' ||
                        s.status === 'CONNECTING' ||
                        s.status === 'RECONNECTING',
                    );
                    if (!previewUseTranscode && !isWebNativeVideo(previewVideo) && !anyStreamActive) {
                      setPreviewUseTranscode(true);
                    } else {
                      setPreviewFailed(true);
                    }
                  }}
                  className="h-full w-full object-contain"
                />
              ) : (
                <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-6 text-center">
                  <Film className="h-8 w-8 text-zinc-500" />
                  <p className="text-sm font-medium text-zinc-200">
                    Unable to load video preview stream
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setPreviewFailed(false);
                      setPreviewUseTranscode(true);
                    }}
                    className="rounded-md border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-white/15 cursor-pointer"
                  >
                    Retry FFmpeg Preview
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Thumbnail Studio Modal */}
      {thumbModalVideo && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="w-full max-w-xl overflow-hidden rounded-xl border border-white/[0.1] bg-[#141720] p-5 space-y-5">
            <div className="flex items-center justify-between border-b border-white/[0.08] pb-3">
              <div className="min-w-0">
                <h3 className="truncate font-display text-base font-semibold text-zinc-100">
                  Thumbnail Settings
                </h3>
                <p className="truncate text-xs text-zinc-400">{thumbModalVideo.originalName}</p>
              </div>
              <button
                type="button"
                onClick={() => setThumbModalVideoId(null)}
                className="rounded-md p-1.5 text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <ThumbnailFrame
              src={getVideoThumbSrc(thumbModalVideo)}
              alt={`${thumbModalVideo.originalName} thumbnail preview`}
              className="aspect-video w-full rounded-lg"
              iconClassName="h-8 w-8 text-zinc-600"
            />

            {/* Capture Frame from Video */}
            <div className="space-y-2.5 rounded-lg border border-white/[0.08] bg-[#0B0C10] p-3.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-zinc-200">Capture Frame from Video</span>
                <span className="font-mono text-zinc-400 tabular-nums">
                  {formatDuration(captureSec)} / {formatDuration(thumbModalVideo.durationSec)}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <input
                  type="range"
                  min={0}
                  max={Math.max(1, Math.floor(thumbModalVideo.durationSec))}
                  value={captureSec}
                  onChange={(e) => setCaptureSec(Number(e.target.value))}
                  className="flex-1 accent-rose-600 cursor-pointer"
                />
                <button
                  type="button"
                  disabled={thumbBusy}
                  onClick={() => void handleCaptureFrame()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-500 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Camera className="h-3.5 w-3.5" />
                  {thumbBusy ? 'Capturing...' : 'Capture Frame'}
                </button>
              </div>
            </div>

            {/* Upload Custom Image or Download */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.08] pt-3">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={thumbFileRef}
                  type="file"
                  accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"
                  onChange={(e) => void handleCustomThumbUpload(e.target.files?.[0])}
                  className="sr-only"
                  id="video-thumb-upload"
                />
                <label
                  htmlFor="video-thumb-upload"
                  className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.12] bg-white/[0.05] px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/[0.1] whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <ImagePlus className="h-3.5 w-3.5" />
                  Upload Custom Image
                </label>

                {thumbModalVideo.thumbnailFilename && (
                  <a
                    href={apiUrl(`/api/videos/${thumbModalVideo.id}/thumbnail?download=1`)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.1] bg-white/[0.03] px-3 py-2 text-xs text-zinc-300 hover:bg-white/[0.08] whitespace-nowrap shrink-0"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Download 1280×720
                  </a>
                )}
              </div>

              <button
                type="button"
                onClick={() => setThumbModalVideoId(null)}
                className="rounded-md border border-white/[0.1] px-3.5 py-2 text-xs font-medium text-zinc-300 hover:bg-white/[0.06] cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
