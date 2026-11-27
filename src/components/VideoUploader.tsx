import { useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, FileVideo, Upload, X } from 'lucide-react';
import type { UploadProgressDetail } from '../hooks/useStreamSocket';
import type { VideoAsset } from '../types/streaming';
import { formatBytes, formatDuration } from '../utils/format';

interface VideoUploaderProps {
  maxUploadBytes: number;
  compact?: boolean;
  onUpload: (
    file: File,
    onProgress: (pct: number, detail?: UploadProgressDetail) => void,
    signal?: AbortSignal,
  ) => Promise<VideoAsset>;
  onUploaded?: (video: VideoAsset) => void;
}

const ALLOWED_EXT_REGEX = /\.(mp4|mov|mkv|m4v)$/i;
const ALLOWED_MIME_PREFIXES = ['video/mp4', 'video/quicktime', 'video/x-matroska', 'video/matroska', 'video/x-m4v'];

export function VideoUploader({
  maxUploadBytes,
  compact = false,
  onUpload,
  onUploaded,
}: VideoUploaderProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [detail, setDetail] = useState<UploadProgressDetail | null>(null);
  const [fileName, setFileName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setSuccessMsg(null);

    const mimeLower = (file.type || '').toLowerCase();
    const isAllowedExt = ALLOWED_EXT_REGEX.test(file.name);
    const isAllowedMime = ALLOWED_MIME_PREFIXES.some((m) => mimeLower.startsWith(m));
    if (!isAllowedExt && !isAllowedMime) {
      setError('Unsupported format. Please select an MP4, MOV, or MKV video file.');
      return;
    }

    if (file.size <= 0) {
      setError('Selected video file is empty or unreadable.');
      return;
    }

    if (file.size > maxUploadBytes) {
      setError(`File exceeds the maximum upload limit (${formatBytes(maxUploadBytes)}).`);
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;

    setUploading(true);
    setProgress(0);
    setDetail(null);
    setFileName(file.name);

    try {
      const created = await onUpload(
        file,
        (pct, info) => {
          setProgress(pct);
          if (info) setDetail(info);
        },
        controller.signal,
      );
      setSuccessMsg(`Uploaded ${created.originalName} (${formatBytes(created.sizeBytes)})`);
      onUploaded?.(created);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to upload video.');
    } finally {
      abortRef.current = null;
      setUploading(false);
      setDetail(null);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  const etaSec =
    detail && detail.speedBytesPerSec > 0 && detail.totalBytes > detail.uploadedBytes
      ? Math.round((detail.totalBytes - detail.uploadedBytes) / detail.speedBytesPerSec)
      : 0;

  return (
    <div className="space-y-2.5">
      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (!uploading) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (!uploading) {
            void handleFile(e.dataTransfer.files?.[0]);
          }
        }}
        className={`relative rounded-lg border border-dashed transition-colors ${
          dragging
            ? 'border-rose-500/60 bg-rose-500/[0.06]'
            : 'border-white/[0.14] bg-white/[0.02] hover:border-white/[0.24]'
        } ${compact ? 'px-4 py-3.5' : 'px-6 py-8'}`}
      >
        <input
          ref={inputRef}
          type="file"
          accept=".mp4,.mov,.mkv,video/mp4,video/quicktime,video/x-matroska"
          disabled={uploading}
          onChange={(e) => void handleFile(e.target.files?.[0])}
          className="sr-only"
          id={compact ? 'compact-video-upload' : 'library-video-upload'}
        />

        {uploading ? (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="flex items-center gap-2 font-medium text-zinc-200 truncate">
                <FileVideo className="h-4 w-4 text-rose-400 shrink-0" />
                <span className="truncate">{fileName}</span>
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <span className="font-mono text-zinc-300 tabular-nums">{progress}%</span>
                <button
                  type="button"
                  onClick={() => abortRef.current?.abort()}
                  title="Cancel upload"
                  className="rounded p-1 text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
              <div
                className="h-full bg-rose-500 transition-[width] duration-150"
                style={{ width: `${progress}%` }}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400">
              <span>
                {detail?.phase === 'processing'
                  ? 'Finalizing file, inspecting with FFprobe & generating thumbnail...'
                  : detail
                    ? `${formatBytes(detail.uploadedBytes)} / ${formatBytes(detail.totalBytes)}`
                    : 'Preparing chunked upload...'}
              </span>
              {detail && detail.phase === 'uploading' && detail.speedBytesPerSec > 0 && (
                <span className="font-mono text-[11px] text-zinc-400 tabular-nums">
                  {formatBytes(detail.speedBytesPerSec)}/s · ETA {formatDuration(etaSec)}
                </span>
              )}
            </div>
          </div>
        ) : (
          <div
            className={`flex ${
              compact
                ? 'flex-row items-center justify-between gap-3'
                : 'flex-col items-center text-center gap-3'
            }`}
          >
            <div
              className={
                compact ? 'flex items-center gap-3 min-w-0' : 'flex flex-col items-center gap-2'
              }
            >
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-white/[0.08] bg-white/[0.04] text-zinc-300">
                <Upload className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-medium text-zinc-200 truncate">
                  {compact ? 'Upload MP4, MOV, or MKV' : 'Drop a video file here, or browse'}
                </p>
                <p className="text-xs text-zinc-500">
                  MP4, MOV, MKV · Resumable 2 MB chunks · Max {formatBytes(maxUploadBytes)}
                </p>
              </div>
            </div>
            <label
              htmlFor={compact ? 'compact-video-upload' : 'library-video-upload'}
              className="cursor-pointer rounded-md border border-white/[0.12] bg-white/[0.06] px-3.5 py-2 text-xs font-medium text-zinc-100 transition-colors hover:bg-white/[0.12] whitespace-nowrap shrink-0"
            >
              Choose File
            </label>
          </div>
        )}
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-md border border-red-500/25 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
          <span>{error}</span>
        </div>
      )}

      {successMsg && (
        <div className="flex items-start gap-2 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
          <span>{successMsg}</span>
        </div>
      )}
    </div>
  );
}
