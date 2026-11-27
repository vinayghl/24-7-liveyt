import { useState } from 'react';
import { Check, Film, Play, Search, Trash2, X } from 'lucide-react';
import type { StreamConfigPublic, VideoAsset } from '../types/streaming';
import { formatBytes, formatDuration, formatTimestamp } from '../utils/format';
import { VideoUploader } from './VideoUploader';

interface VideoLibraryViewProps {
  videos: VideoAsset[];
  streams: StreamConfigPublic[];
  selectedStreamId: string;
  storageUsedBytes: number;
  storageLimitBytes: number;
  maxUploadBytes: number;
  onUploadVideo: (file: File, onProgress: (pct: number) => void) => Promise<VideoAsset>;
  onDeleteVideo: (videoId: string) => Promise<void>;
  onSelectForStream: (streamId: string, videoId: string) => Promise<void>;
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
  onNotify,
}: VideoLibraryViewProps) {
  const [query, setQuery] = useState('');
  const [previewVideo, setPreviewVideo] = useState<VideoAsset | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const activeStream = streams.find((s) => s.id === selectedStreamId) ?? streams[0] ?? null;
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

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="font-display text-xl font-semibold text-zinc-100">Video Library</h2>
          <p className="text-sm text-zinc-400">
            Upload MP4, MOV, or MKV broadcast sources stored persistently on server disk.
          </p>
        </div>

        <div className="w-full sm:w-64 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>Server Storage</span>
            <span className="font-mono text-zinc-200">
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
        onUploaded={(v) => onNotify('success', `Uploaded ${v.originalName}.`)}
      />

      {/* Library Search & Table */}
      <div className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#111318]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] px-4 py-3">
          <span className="text-xs font-medium text-zinc-300">
            Uploaded Videos ({filteredVideos.length})
          </span>
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search videos..."
              className="w-full rounded-md border border-white/[0.08] bg-[#0B0C10] py-1.5 pl-8 pr-3 text-xs text-zinc-100 placeholder-zinc-500 focus:border-rose-500/60 focus:outline-none"
            />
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
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-white/[0.08] bg-white/[0.02] text-xs font-medium text-zinc-400">
                <tr>
                  <th className="px-4 py-3">Filename</th>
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
                        <div className="max-w-[260px] truncate font-medium text-zinc-100" title={video.originalName}>
                          {video.originalName}
                        </div>
                        <div className="text-xs text-zinc-500 mt-0.5">
                          {video.width}×{video.height} · {video.fps} fps ·{' '}
                          {video.hasAudio ? `Audio (${video.audioCodec})` : 'Silent (Auto AAC on stream)'}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-zinc-300">
                        {video.videoCodec.toUpperCase()} · {video.bitrateKbps} kbps
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs text-zinc-200 tabular-nums">
                        {formatDuration(video.durationSec)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs text-zinc-200 tabular-nums">
                        {formatBytes(video.sizeBytes)}
                      </td>
                      <td className="px-4 py-3 text-xs text-zinc-400">
                        {formatTimestamp(video.uploadedAt)}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setPreviewVideo(video)}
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
                                'Select for Stream'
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
                  {previewVideo.width}×{previewVideo.height} · {formatDuration(previewVideo.durationSec)} ·{' '}
                  {formatBytes(previewVideo.sizeBytes)}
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
              <video
                src={`/api/videos/${previewVideo.id}/content`}
                controls
                autoPlay
                loop
                className="h-full w-full object-contain"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
