import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { DATA_DIR, IS_EPHEMERAL_SANDBOX, getEffectiveCpuCount } from './config.ts';
import { computeDestinationFingerprint, decryptSecret, sanitizeLogText } from './crypto.ts';
import { probeVideoFile } from './ffprobe.ts';
import { MpegTsKeyframeGate } from './mpegtsGate.ts';
import { store, type StoredStreamRecord } from './store.ts';
import { resolveSafeVideoPath, validateRtmpUrl } from './validation.ts';
import type {
  StreamConfigPublic,
  StreamLogEntry,
  StreamTelemetry,
  VideoAsset,
} from '../src/types/streaming.ts';

interface ParsedFfmpegProgress {
  frame: number;
  fps: number;
  sizeKb: number;
  encodedTimeSec: number;
  bitrateKbps: number;
  speed: string;
  dup: number;
  drop: number;
}

interface ActiveWorker {
  streamId: string;
  sessionId: string;
  video: VideoAsset;
  videoPath: string;
  rtmpBaseUrl: string;
  secretKey: string;
  destinationFingerprint: string;

  producerProcess: ChildProcess | null;
  publisherProcess: ChildProcess | null;
  publisherSpawning: boolean;
  gate: MpegTsKeyframeGate;

  // Continuous playback timeline ledger (independent of frontend & output reconnects)
  startOffsetSec: number;
  sessionBaseTimelineOffsetSec: number;
  producerWrapRolloverSec: number;
  producerTsOffsetSec: number;
  producerIsTailPass: boolean;
  baseTimelineOffsetSec: number;
  currentPlaybackPositionSec: number;
  currentMediaTimelineSec: number;
  loopCount: number;

  // Producer health metrics
  concatManifestPath: string | null;
  loopDurationSec: number;
  producerStderrBuffer: string;
  producerLastErrorLine: string | null;
  producerFrame: number;
  producerFps: number;
  producerDropped: number;
  producerDuped: number;
  producerLastAdvanceAtMs: number;
  producerStartedAtMs: number;
  producerSampleAtMs: number;
  producerSampleFrame: number;
  producerSampleEncodedSec: number;
  producerCompletedSinglePlay: boolean;
  producerSlowWarned: boolean;
  producerIsPassthrough: boolean;
  producerAdapting: boolean;
  producerActiveResolution: string | null;
  publisherNeedsAdaptationReconnect: boolean;
  effectiveProducerFps: 30 | 60;
  slowEncodeStreak: number;
  cpuFallbackLevel: 0 | 1 | 2 | 3;

  // Publisher health metrics
  publisherStderrBuffer: string;
  publisherLastErrorLine: string | null;
  publisherFrame: number;
  publisherSizeKb: number;
  publisherBitrateKbps: number;
  publisherFps: number;
  publisherEncodedTimeSec: number;
  publisherSpeed: string;
  publisherLastAdvanceAtMs: number;
  publisherConnectedAtMs: number;

  stopping: boolean;
  hasBeenLive: boolean;
  tcpConnected: boolean;
  reconnectAttempt: number;
  producerRestartAttempt: number;
  reconnectTimer: NodeJS.Timeout | null;
  producerRestartTimer: NodeJS.Timeout | null;
  watchdogTimer: NodeJS.Timeout | null;
  persistTimer: NodeJS.Timeout | null;
}

const MAX_LOGS_PER_STREAM = 180;
const MAX_PRE_LIVE_RETRIES = 5;
const WATCHDOG_INTERVAL_MS = 5_000;
const PUBLISHER_STALL_TIMEOUT_MS = 30_000;
const PUBLISHER_HANDSHAKE_TIMEOUT_MS = 45_000;
const PRODUCER_FREEZE_TIMEOUT_MS = 35_000;
const POSITION_PERSIST_INTERVAL_MS = 15_000;
const MAX_STDERR_BUFFER_CHARS = 16_384;
// 2^33 / 90000 Hz = exact 33-bit MPEG-TS PTS wrap interval (~26.512 hours)
const TS_PTS_WRAP_SEC = 8589934592 / 90000;

function normalizeLoopStartOffset(offsetSec: number, durationSec: number, loop: boolean): number {
  if (!Number.isFinite(offsetSec) || offsetSec <= 0 || !Number.isFinite(durationSec) || durationSec <= 0) {
    return 0;
  }
  if (loop) {
    const mod = ((offsetSec % durationSec) + durationSec) % durationSec;
    const minTailSec = Math.min(5.0, durationSec * 0.25);
    // Avoid seeking into the final <5s tail or redundant <0.5s seek; snap cleanly to loop start (0)
    if (mod < 0.5 || mod >= durationSec - minTailSec) {
      return 0;
    }
    return mod;
  }
  const safeMax = Math.max(0, durationSec - Math.min(2.0, durationSec * 0.25));
  return Math.min(safeMax, offsetSec);
}

function parseDurationToSeconds(timeStr: string): number {
  const parts = timeStr.split(':');
  if (parts.length !== 3) return 0;
  const h = Number.parseFloat(parts[0]);
  const m = Number.parseFloat(parts[1]);
  const s = Number.parseFloat(parts[2]);
  if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s)) return 0;
  return Math.max(0, Math.round((h * 3600 + m * 60 + s) * 100) / 100);
}

function parseFfmpegProgress(line: string): ParsedFfmpegProgress | null {
  if (!line.includes('frame=') && !line.includes('time=')) return null;

  const frameMatch = line.match(/frame=\s*(\d+)/);
  const fpsMatch = line.match(/fps=\s*([\d.]+)/);
  const sizeMatch = line.match(/(?:size|Lsize)=\s*(\d+)\s*kB/i);
  const timeMatch = line.match(/time=\s*(-?\d+:\d+:\d+(?:\.\d+)?)/);
  const bitrateMatch = line.match(/bitrate=\s*([\d.]+)\s*kbits\/s/i);
  const speedMatch = line.match(/speed=\s*([^\s]+)/);
  const dupMatch = line.match(/dup=\s*(\d+)/);
  const dropMatch = line.match(/drop=\s*(\d+)/);

  if (!frameMatch && !timeMatch) return null;

  return {
    frame: frameMatch ? Number.parseInt(frameMatch[1], 10) : 0,
    fps: fpsMatch ? Number.parseFloat(fpsMatch[1]) : 0,
    sizeKb: sizeMatch ? Number.parseInt(sizeMatch[1], 10) : 0,
    encodedTimeSec: timeMatch ? parseDurationToSeconds(timeMatch[1]) : 0,
    bitrateKbps: bitrateMatch ? Math.round(Number.parseFloat(bitrateMatch[1])) : 0,
    speed: speedMatch ? speedMatch[1] : '0x',
    dup: dupMatch ? Number.parseInt(dupMatch[1], 10) : 0,
    drop: dropMatch ? Number.parseInt(dropMatch[1], 10) : 0,
  };
}

function probeTcpReachable(host: string, port: number, timeoutMs = 2800): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };

    const socket = net.connect({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function toYoutubeRtmpsFallback(rtmpUrl: string): string | null {
  try {
    const parsed = new URL(rtmpUrl);
    if (parsed.protocol !== 'rtmp:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host === 'a.rtmp.youtube.com' || host === 'b.rtmp.youtube.com') {
      const rtmpsHost = host.replace('.rtmp.', '.rtmps.');
      return `rtmps://${rtmpsHost}${parsed.pathname}${parsed.search}`.replace(/\/+$/, '');
    }
    return null;
  } catch {
    return null;
  }
}

function isTransientAlreadyPublishingError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('already publishing') ||
    lower.includes('netstream.publish.alreadypublishing')
  );
}

function isUnrecoverableAuthOrConfigError(message: string, tcpConnected: boolean): boolean {
  const lower = message.toLowerCase();
  if (isTransientAlreadyPublishingError(lower)) {
    return false;
  }
  if (
    lower.includes('netstream.publish.badname') ||
    lower.includes('403 forbidden') ||
    lower.includes('404 not found') ||
    lower.includes('unauthorized') ||
    lower.includes('authentication failed')
  ) {
    return true;
  }
  if (tcpConnected && (lower.includes('error in the pull function') || lower.includes('input/output error'))) {
    return false;
  }
  return false;
}

function formatFriendlyError(rawError: string, tcpConnected: boolean, rtmpBaseUrl: string): string {
  const lower = rawError.toLowerCase();
  if (
    tcpConnected &&
    (lower.includes('error in the pull function') || lower.includes('input/output error'))
  ) {
    return 'YouTube closed the RTMPS publish handshake. Verify that your Stream Key is valid and your live stream is active in YouTube Studio.';
  }
  if (lower.includes('connection timed out') || lower.includes('etimedout')) {
    if (rtmpBaseUrl.startsWith('rtmp://')) {
      return `Connection timed out to ${rtmpBaseUrl} (port 1935 may be blocked). Switch to encrypted RTMPS (rtmps://a.rtmps.youtube.com/live2).`;
    }
    return `Connection timed out reaching ${rtmpBaseUrl}.`;
  }
  return rawError;
}

interface VerticalEncodingProfile {
  quality: '2160p' | '1440p' | '1080p' | '720p' | '480p' | '360p';
  width: number;
  height: number;
  targetKbps: number;
}

function getVerticalEncodingProfile(
  quality: StoredStreamRecord['quality'] | '360p',
  fps: 30 | 60,
): VerticalEncodingProfile {
  switch (quality) {
    case '2160p':
      return { quality: '2160p', width: 2160, height: 3840, targetKbps: fps === 60 ? 22000 : 16000 };
    case '1440p':
      return { quality: '1440p', width: 1440, height: 2560, targetKbps: fps === 60 ? 12000 : 9000 };
    case '720p':
      return { quality: '720p', width: 720, height: 1280, targetKbps: fps === 60 ? 5500 : 4000 };
    case '480p':
      return { quality: '480p', width: 480, height: 854, targetKbps: fps === 60 ? 3000 : 2500 };
    case '360p':
      return { quality: '360p', width: 360, height: 640, targetKbps: 1200 };
    case '1080p':
    default:
      return { quality: '1080p', width: 1080, height: 1920, targetKbps: fps === 60 ? 7500 : 6000 };
  }
}

export function resolveSafeTranscodeProfile(
  requestedQuality: StoredStreamRecord['quality'],
  requestedFps: 30 | 60,
  cpuCount: number,
  concurrentStreamsCount: number,
  cpuFallbackLevel: 0 | 1 | 2 | 3,
  video?: Pick<VideoAsset, 'width' | 'height' | 'fps' | 'videoCodec'>,
): {
  profile: VerticalEncodingProfile;
  fps: 30 | 60;
  downgradedReason: string | null;
} {
  let effectiveQuality: StoredStreamRecord['quality'] | '360p' = requestedQuality;
  let effectiveFps: 30 | 60 = requestedFps;
  let downgradedReason: string | null = null;

  const maxSourceDim = video ? Math.max(video.width || 0, video.height || 0) : 0;
  const sourceCodecLower = (video?.videoCodec || '').toLowerCase();
  const isHeavySourceCodec =
    sourceCodecLower === 'hevc' ||
    sourceCodecLower === 'h265' ||
    sourceCodecLower === 'vp9' ||
    sourceCodecLower === 'av1';
  const sourceHighDecodeLoad =
    maxSourceDim > 1920 ||
    (isHeavySourceCodec && maxSourceDim >= 1080 && (video?.fps || 30) >= 45);

  if (cpuFallbackLevel >= 3) {
    effectiveQuality = '360p';
    effectiveFps = 30;
    downgradedReason = 'Emergency CPU protection active (360p @ 30 FPS · fast fit) to stay live without buffering.';
  } else if (cpuFallbackLevel === 2) {
    effectiveQuality = '480p';
    effectiveFps = 30;
    downgradedReason = 'Adaptive CPU protection active (480p @ 30 FPS · fast fit) to prevent buffering.';
  } else if (cpuFallbackLevel === 1) {
    if (effectiveQuality === '2160p' || effectiveQuality === '1440p' || effectiveQuality === '1080p') {
      effectiveQuality = '720p';
    }
    effectiveFps = 30;
    downgradedReason = 'Adaptive CPU protection stepped down to 720p @ 30 FPS (fast fit) to maintain >= 1.00x real-time speed.';
  } else if (cpuCount < 1.25) {
    if (sourceHighDecodeLoad || concurrentStreamsCount >= 2) {
      effectiveQuality = '480p';
      effectiveFps = 30;
      downgradedReason = `Container CPU budget is ${cpuCount} vCPU: auto-scaled software transcode to 480p @ 30 FPS (2500k CBR) for smooth >= 1.00x real-time live delivery.`;
    } else if (effectiveQuality === '2160p' || effectiveQuality === '1440p' || effectiveQuality === '1080p') {
      effectiveQuality = '720p';
      effectiveFps = 30;
      downgradedReason = `Container CPU budget is ${cpuCount} vCPU: capped software transcode from ${requestedQuality.toUpperCase()} to 720p @ 30 FPS (4000k CBR) so encode speed stays >= 1.00x real-time.`;
    } else if (effectiveQuality === '720p' && effectiveFps === 60) {
      effectiveFps = 30;
      downgradedReason = `Container CPU budget is ${cpuCount} vCPU: adjusted 720p software transcode to 30 FPS to maintain >= 1.00x speed.`;
    }
  } else if (cpuCount <= 2.25) {
    // Empirically verified on 2 vCPUs: 1080p source -> 1080p30 runs >= 1.25x and 720p60 runs >= 1.25x;
    // decoding 4K/2K or high-FPS HEVC/VP9 into 1080p30 drops below 1.00x, whereas 720p30 holds >= 1.00x.
    if (sourceHighDecodeLoad && (effectiveQuality === '2160p' || effectiveQuality === '1440p' || effectiveQuality === '1080p')) {
      effectiveQuality = '720p';
      effectiveFps = 30;
      downgradedReason = `Server has ${cpuCount} vCPUs: decoding ${video?.width}x${video?.height} (${(video?.videoCodec || 'video').toUpperCase()}) for 1080p+ live encoding falls below 1.00x real-time; auto-scaled software transcode to 720p @ 30 FPS (4000k CBR) for zero-buffering delivery.`;
    } else if (concurrentStreamsCount >= 2 && (effectiveQuality === '2160p' || effectiveQuality === '1440p' || effectiveQuality === '1080p')) {
      effectiveQuality = '720p';
      effectiveFps = 30;
      downgradedReason = `2-vCPU host running ${concurrentStreamsCount} concurrent streams: auto-scaled software transcode to 720p @ 30 FPS (4000k CBR) to keep >= 1.00x speed.`;
    } else if (effectiveQuality === '2160p' || effectiveQuality === '1440p') {
      effectiveQuality = '1080p';
      effectiveFps = 30;
      downgradedReason = `Server has ${cpuCount} vCPUs: software transcoding ${requestedQuality.toUpperCase()} is capped to 1080p @ 30 FPS (6000k CBR) for smooth zero-buffering live delivery (upload native 9:16 H.264/AAC MP4 for full 2K/4K passthrough).`;
    } else if (effectiveQuality === '1080p' && effectiveFps === 60) {
      effectiveFps = 30;
      downgradedReason = `Server has ${cpuCount} vCPUs: 1080p software transcode runs at 30 FPS (6000k CBR) so encode speed stays >= 1.25x without 3s buffering (use 720p 60 FPS for 60fps transcoding, or upload native 1080x1920 60fps H.264/AAC MP4 for passthrough).`;
    }
  } else if (cpuCount <= 4.25) {
    if (effectiveQuality === '2160p') {
      effectiveQuality = '1440p';
      effectiveFps = 30;
      downgradedReason = `Server has ${cpuCount} vCPUs: 4K software transcode adjusted to 1440p @ 30 FPS to maintain >= 1.00x speed.`;
    } else if (effectiveQuality === '1440p' && effectiveFps === 60) {
      effectiveFps = 30;
      downgradedReason = `Server has ${cpuCount} vCPUs: 1440p software transcode adjusted to 30 FPS to maintain >= 1.00x speed.`;
    }
  }

  return {
    profile: getVerticalEncodingProfile(effectiveQuality, effectiveFps),
    fps: effectiveFps,
    downgradedReason,
  };
}

export function buildProducerArgs(
  stream: StoredStreamRecord,
  video: VideoAsset,
  videoPath: string,
  startOffsetSec: number,
  producerTsOffsetSec: number,
  concurrentStreamsCount: number,
  cpuFallbackLevel: 0 | 1 | 2 | 3,
  concatManifestPath: string | null = null,
): {
  args: string[];
  width: number;
  height: number;
  fps: 30 | 60;
  fitMode: 'blur' | 'crop' | 'stretch' | 'pad';
  targetKbps: number;
  passthrough: boolean;
  isTailPass: boolean;
  usedAlignedConcat: boolean;
  downgradedReason: string | null;
} {
  const args: string[] = ['-hide_banner', '-loglevel', 'verbose', '-fflags', '+genpts', '-re'];

  // Shorts-Only Vertical Streaming Mode: NEVER send horizontal 16:9.
  const requestedProfile = getVerticalEncodingProfile(stream.quality, stream.fps);
  const requestedFitMode: 'blur' | 'crop' | 'stretch' =
    stream.verticalFitMode === 'crop' || stream.verticalFitMode === 'stretch'
      ? stream.verticalFitMode
      : 'blur';
  const fitMode: 'blur' | 'crop' | 'stretch' | 'pad' =
    cpuFallbackLevel >= 1 && requestedFitMode === 'blur' ? 'pad' : requestedFitMode;

  const cpuCount = getEffectiveCpuCount();
  const isSourceAlreadyVertical916 =
    video.width > 0 &&
    video.height > 0 &&
    video.width < video.height &&
    Math.abs(video.width / video.height - 9 / 16) < 0.025;

  const hasAlignedAvTracks =
    !video.hasAudio ||
    !video.videoDurationSec ||
    !video.audioDurationSec ||
    Math.abs(video.videoDurationSec - video.audioDurationSec) <= 0.08;
  const hasBroadcastSafeGop =
    typeof video.keyframeIntervalSec === 'number' &&
    video.keyframeIntervalSec > 0 &&
    video.keyframeIntervalSec <= 4.1;

  // Native Portrait 9:16 H.264+AAC CBR/CFR sources with <=4s keyframes & zero display rotation stream at <2% CPU via copy
  const canUsePortraitHighResPassthrough =
    cpuFallbackLevel === 0 &&
    !video.hasDisplayRotation &&
    !video.isVfr &&
    hasBroadcastSafeGop &&
    hasAlignedAvTracks &&
    (requestedProfile.quality === '2160p' ||
      requestedProfile.quality === '1440p' ||
      (requestedProfile.quality === '1080p' && stream.fps === 60) ||
      (requestedProfile.quality === '1080p' && concurrentStreamsCount >= 2)) &&
    video.width === requestedProfile.width &&
    video.height === requestedProfile.height &&
    requestedProfile.width < requestedProfile.height &&
    video.videoCodec.toLowerCase() === 'h264' &&
    video.hasAudio &&
    (video.audioCodec || '').toLowerCase() === 'aac' &&
    video.bitrateKbps >= Math.round(requestedProfile.targetKbps * 0.5) &&
    Math.abs(video.fps - stream.fps) <= 1.5;

  // CRITICAL: Never combine `-ss` with `-stream_loop -1` in FFmpeg (causes EOF seek loops & negative PTS).
  // Also, when looping MP4s whose audio & video track lengths differ (>60ms), `-stream_loop -1 -i video.mp4`
  // pauses video for 400ms–1000ms+ at every loop boundary; using concat demuxer with matching outpoint eliminates the freeze.
  const isTailPass = startOffsetSec >= 0.5;
  const usedAlignedConcat = Boolean(!isTailPass && stream.loop && !canUsePortraitHighResPassthrough && concatManifestPath);
  if (isTailPass) {
    args.push('-ss', startOffsetSec.toFixed(3), '-i', videoPath);
  } else if (usedAlignedConcat && concatManifestPath) {
    args.push('-stream_loop', '-1', '-f', 'concat', '-safe', '0', '-i', concatManifestPath);
  } else if (stream.loop) {
    args.push('-stream_loop', '-1', '-i', videoPath);
  } else {
    args.push('-i', videoPath);
  }

  if (canUsePortraitHighResPassthrough) {
    args.push(
      '-map',
      '0:v:0',
      '-map',
      '0:a:0',
      '-c:v',
      'copy',
      '-bsf:v',
      'h264_mp4toannexb',
      '-c:a',
      'copy',
    );
    if (producerTsOffsetSec > 0.01) {
      args.push('-output_ts_offset', producerTsOffsetSec.toFixed(3));
    }
    args.push(
      '-muxdelay',
      '0',
      '-muxpreload',
      '0',
      '-mpegts_flags',
      '+resend_headers',
      '-pat_period',
      '0.1',
      '-max_muxing_queue_size',
      '1024',
      '-flush_packets',
      '1',
      '-f',
      'mpegts',
      'pipe:1',
    );

    return {
      args,
      width: requestedProfile.width,
      height: requestedProfile.height,
      fps: stream.fps,
      fitMode,
      targetKbps: video.bitrateKbps,
      passthrough: true,
      isTailPass,
      usedAlignedConcat: false,
      downgradedReason: null,
    };
  }

  const safeTarget = resolveSafeTranscodeProfile(
    stream.quality,
    stream.fps,
    cpuCount,
    concurrentStreamsCount,
    cpuFallbackLevel,
    video,
  );
  const { width: outW, height: outH, targetKbps } = safeTarget.profile;
  const effectiveFps = safeTarget.fps;
  const videoBitrate = `${targetKbps}k`;
  // 1.0s VBV window keeps CBR delivery tight and avoids startup bitrate overshoot or VBV valleys
  const bufSize = `${targetKbps}k`;
  // YouTube Studio recommends a 2-second keyframe interval (fps * 2) for efficient CBR ingestion
  const gop = effectiveFps * 2;

  if (!video.hasAudio) {
    // Only the main video input uses `-re`; applying a second `-re` to anullsrc creates dual-clock pacing jitter
    args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
  }

  // Use 'ultrafast' + pre-scaling fps=${effectiveFps} so live software transcoding comfortably clears >= 1.2x real-time
  const preset = 'ultrafast';

  if (fitMode === 'blur' && !isSourceAlreadyVertical916) {
    const bgW = 144;
    const bgH = 256;
    const preScaleBeforeSplit =
      video.width > outW || video.height > outH
        ? `[0:v]fps=${effectiveFps},scale=${outW}:${outH}:force_original_aspect_ratio=decrease:flags=fast_bilinear,split=2[fg][bg_src];[bg_src]scale=${bgW}:${bgH}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${bgW}:${bgH},boxblur=6:1,scale=${outW}:${outH}:flags=fast_bilinear[bg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p[vout]`
        : `[0:v]fps=${effectiveFps},split=2[bg_src][fg_src];[bg_src]scale=${bgW}:${bgH}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${bgW}:${bgH},boxblur=6:1,scale=${outW}:${outH}:flags=fast_bilinear[bg];[fg_src]scale=${outW}:${outH}:force_original_aspect_ratio=decrease:flags=fast_bilinear[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p[vout]`;
    args.push('-filter_complex', preScaleBeforeSplit, '-map', '[vout]');
    if (video.hasAudio) {
      args.push('-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0');
    } else {
      args.push('-map', '1:a:0');
      if (!stream.loop) {
        args.push('-shortest');
      }
    }
  } else {
    const vf =
      fitMode === 'crop'
        ? // Crop to exact 9:16 BEFORE scaling so 16:9 sources never upscale to 3413x1920 first (saves ~50% CPU)
          `fps=${effectiveFps},crop='min(iw,trunc(ih*${outW}/${outH}/2)*2)':'min(ih,trunc(iw*${outH}/${outW}/2)*2)',scale=${outW}:${outH}:flags=fast_bilinear,setsar=1,format=yuv420p`
        : fitMode === 'blur' || fitMode === 'pad'
          ? `fps=${effectiveFps},scale=${outW}:${outH}:force_original_aspect_ratio=decrease:flags=fast_bilinear,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p`
          : `fps=${effectiveFps},scale=${outW}:${outH}:flags=fast_bilinear,setsar=1,format=yuv420p`;

    if (!video.hasAudio) {
      args.push('-map', '0:v:0', '-map', '1:a:0');
      if (!stream.loop) {
        args.push('-shortest');
      }
    } else {
      args.push('-af', 'aresample=async=1:first_pts=0');
    }
    args.push('-vf', vf);
  }

  const encoderThreads = String(
    Math.max(1, Math.min(4, Math.floor(cpuCount / Math.max(1, concurrentStreamsCount)) || 1)),
  );

  args.push(
    '-c:v',
    'libx264',
    '-preset',
    preset,
    '-tune',
    'zerolatency',
    '-threads',
    encoderThreads,
    '-vsync',
    'cfr',
    '-r',
    String(effectiveFps),
    '-g',
    String(gop),
    '-keyint_min',
    String(gop),
    '-sc_threshold',
    '0',
    '-flags',
    '+cgop',
    '-b:v',
    videoBitrate,
    '-minrate',
    videoBitrate,
    '-maxrate',
    videoBitrate,
    '-bufsize',
    bufSize,
    '-x264-params',
    'nal-hrd=cbr:force-cfr=1:filler=1',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-ar',
    '44100',
    '-ac',
    '2',
  );

  if (producerTsOffsetSec > 0.01) {
    args.push('-output_ts_offset', producerTsOffsetSec.toFixed(3));
  }

  args.push(
    '-muxdelay',
    '0',
    '-muxpreload',
    '0',
    '-mpegts_flags',
    '+resend_headers',
    '-pat_period',
    '0.1',
    '-max_muxing_queue_size',
    '1024',
    '-flush_packets',
    '1',
    '-f',
    'mpegts',
    'pipe:1',
  );

  return {
    args,
    width: outW,
    height: outH,
    fps: effectiveFps,
    fitMode,
    targetKbps,
    passthrough: false,
    isTailPass,
    usedAlignedConcat,
    downgradedReason: safeTarget.downgradedReason,
  };
}

function buildPublisherArgs(timelineOffsetSec: number, rtmpDestination: string): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'verbose',
    '-flags',
    'low_delay',
    '-analyzeduration',
    '1500000',
    '-probesize',
    '2097152',
    '-copyts',
    '-f',
    'mpegts',
    '-i',
    'pipe:0',
    '-map',
    '0:v:0',
    '-map',
    '0:a:0',
    '-c:v',
    'copy',
    '-c:a',
    'copy',
    '-bsf:a',
    'aac_adtstoasc',
    '-output_ts_offset',
    Math.max(0, timelineOffsetSec).toFixed(3),
    '-max_muxing_queue_size',
    '1024',
    '-flush_packets',
    '1',
    '-flvflags',
    'no_duration_filesize',
    '-f',
    'flv',
    rtmpDestination,
  ];
}

function isChildAlive(proc: ChildProcess | null): proc is ChildProcess {
  return Boolean(proc && proc.exitCode === null && proc.signalCode === null);
}

const terminatingProcesses = new WeakSet<ChildProcess>();

/**
 * Cleanly terminates an FFmpeg child process.
 * IMPORTANT: Never gate SIGKILL on `!proc.killed`, because Node sets `proc.killed = true`
 * immediately upon `proc.kill('SIGTERM')`, even if the child ignores SIGTERM!
 */
function terminateProcess(
  proc: ChildProcess | null,
  forceKillAfterMs = 1500,
  closeStdin = false,
): void {
  if (!isChildAlive(proc)) return;
  if (closeStdin && proc.stdin && !proc.stdin.destroyed) {
    try {
      proc.stdin.end();
      proc.stdin.destroy();
    } catch {
      // ignore
    }
  }
  if (terminatingProcesses.has(proc)) return;
  terminatingProcesses.add(proc);

  const forceTimer = setTimeout(() => {
    if (isChildAlive(proc)) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }, forceKillAfterMs);
  forceTimer.unref();

  try {
    proc.kill('SIGTERM');
  } catch {
    // ignore
  }
}

function killProcessGracefully(proc: ChildProcess | null, timeoutMs = 2500): Promise<void> {
  if (!isChildAlive(proc)) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      resolve();
    };

    const forceTimer = setTimeout(() => {
      if (isChildAlive(proc)) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      finish();
    }, timeoutMs);
    forceTimer.unref();

    proc.once('close', finish);
    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.end();
      }
      proc.kill('SIGTERM');
    } catch {
      finish();
    }
  });
}

class StreamManager extends EventEmitter {
  private workers = new Map<string, ActiveWorker>();
  private startingIds = new Set<string>();
  private logsByStream = new Map<string, StreamLogEntry[]>();
  private supervisorTimer: NodeJS.Timeout | null = null;
  private isShuttingDown = false;

  public hasRunningStreams(): boolean {
    if (this.workers.size > 0) return true;
    return store.getStoredStreams().some((s) => s.desiredState === 'running');
  }

  public startSupervisor(): void {
    if (this.supervisorTimer) return;
    this.supervisorTimer = setInterval(() => {
      if (this.isShuttingDown) return;
      const streams = store.getStoredStreams();
      for (const stream of streams) {
        if (
          stream.desiredState === 'running' &&
          !this.workers.has(stream.id) &&
          !this.startingIds.has(stream.id)
        ) {
          this.appendLog(
            stream.id,
            'warn',
            'Broadcast supervisor detected stopped worker while 24/7 mode is active. Resuming from saved playback position...',
          );
          void this.relaunchFromSupervisor(stream.id);
        }
      }
    }, 15_000);
    this.supervisorTimer.unref();
  }

  private async relaunchFromSupervisor(streamId: string): Promise<void> {
    if (this.startingIds.has(streamId) || this.workers.has(streamId) || this.isShuttingDown) {
      return;
    }
    try {
      await this.startStream(streamId);
    } catch (err) {
      const statusCode =
        err && typeof err === 'object' && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 500;
      const message = err instanceof Error ? err.message : 'Failed to relaunch stream.';
      const isPermanentConfigError = statusCode === 400 || statusCode === 404;
      store.updateStream(streamId, {
        status: isPermanentConfigError ? 'ERROR' : 'RECONNECTING',
        desiredState: isPermanentConfigError ? 'stopped' : 'running',
        pid: null,
        lastError: message,
      });
      this.appendLog(streamId, isPermanentConfigError ? 'error' : 'warn', message);
      this.emitStreamUpdate(streamId);
    }
  }

  public async bootstrapRecovery(): Promise<void> {
    const history = store.getHistory();
    for (const session of history) {
      if (!session.endedAt) {
        const parentStream = store.getStreamById(session.streamId);
        const willResume = parentStream?.desiredState === 'running';
        const endedAt = new Date().toISOString();
        const durationSec = Math.max(
          0,
          Math.round((Date.parse(endedAt) - Date.parse(session.startedAt)) / 1000),
        );
        store.updateHistorySession(session.id, {
          endedAt,
          durationSec,
          finalStatus: willResume ? 'STOPPED' : 'ERROR',
          stopReason: willResume
            ? 'Server restarted (auto-resuming from saved position)'
            : 'Server restarted unexpectedly',
        });
      }
    }

    const streams = store.getStoredStreams();
    let resumedCount = 0;
    for (const stream of streams) {
      if (stream.desiredState === 'running') {
        if (resumedCount > 0) {
          // Stagger multi-stream recovery slightly so CPU/FFmpeg initialization doesn't spike concurrently
          await new Promise((resolve) => setTimeout(resolve, 750));
        }
        const resumePos = Math.round(stream.playbackPositionSec ?? 0);
        this.appendLog(
          stream.id,
          'info',
          `Server recovery detected active 24/7 broadcast configuration. Resuming at ${resumePos}s...`,
        );
        await this.relaunchFromSupervisor(stream.id);
        resumedCount += 1;
      } else if (stream.status !== 'OFFLINE' && stream.status !== 'ERROR') {
        store.updateStream(stream.id, { status: 'OFFLINE', pid: null });
      }
    }
  }

  public getLogs(streamId: string): StreamLogEntry[] {
    return this.logsByStream.get(streamId) ?? [];
  }

  public getAllLogsMap(): Record<string, StreamLogEntry[]> {
    const out: Record<string, StreamLogEntry[]> = {};
    for (const [streamId, entries] of this.logsByStream.entries()) {
      out[streamId] = entries;
    }
    return out;
  }

  public clearLogs(streamId: string): void {
    this.logsByStream.set(streamId, []);
  }

  public getActiveWorkerCount(): number {
    return this.workers.size;
  }

  public isVideoInUse(videoId: string): boolean {
    for (const worker of this.workers.values()) {
      const stream = store.getStreamById(worker.streamId);
      if (stream?.videoId === videoId) return true;
    }
    return false;
  }

  private appendLog(streamId: string, level: 'info' | 'warn' | 'error', rawMessage: string): void {
    const worker = this.workers.get(streamId);
    const secrets = worker ? [worker.secretKey] : [];
    const message = sanitizeLogText(rawMessage.trim(), secrets);
    if (!message) return;

    const entry: StreamLogEntry = {
      id: `log_${crypto.randomUUID().slice(0, 10)}`,
      streamId,
      timestamp: new Date().toISOString(),
      level,
      message,
    };

    const list = this.logsByStream.get(streamId) ?? [];
    list.push(entry);
    if (list.length > MAX_LOGS_PER_STREAM) {
      list.splice(0, list.length - MAX_LOGS_PER_STREAM);
    }
    this.logsByStream.set(streamId, list);
    this.emit('stream:log', entry);
  }

  private emitStreamUpdate(streamId: string): void {
    const record = store.getStreamById(streamId);
    if (!record) return;
    const pub = store.toPublicStream(record);
    this.emit('stream:updated', pub);
  }

  private emitHistoryUpdate(): void {
    this.emit('history:updated', store.getHistory());
  }

  private updateContinuousClock(worker: ActiveWorker, fallbackElapsedSec = 0): void {
    const stream = store.getStreamById(worker.streamId);
    if (!stream) return;

    const gateStats = worker.gate.getStats();
    const currentRunElapsed = Math.max(gateStats.unwrappedElapsedSec, fallbackElapsedSec);
    const rawPos = worker.startOffsetSec + currentRunElapsed;
    const duration = worker.loopDurationSec > 0 ? worker.loopDurationSec : worker.video.durationSec;

    if (duration > 0) {
      if (stream.loop) {
        worker.currentPlaybackPositionSec = rawPos % duration;
        worker.loopCount = Math.floor(rawPos / duration) + 1;
      } else {
        worker.currentPlaybackPositionSec = Math.min(duration, rawPos);
        worker.loopCount = 1;
      }
    } else {
      worker.currentPlaybackPositionSec = rawPos;
      worker.loopCount = 1;
    }

    worker.currentMediaTimelineSec =
      worker.sessionBaseTimelineOffsetSec +
      worker.producerWrapRolloverSec +
      worker.producerTsOffsetSec +
      currentRunElapsed;
    store.updateStreamPlaybackState(
      worker.streamId,
      worker.currentPlaybackPositionSec,
      worker.currentMediaTimelineSec,
      false,
    );
  }

  private emitCompositeTelemetry(worker: ActiveWorker): void {
    const stream = store.getStreamById(worker.streamId);
    if (!stream || worker.stopping) return;

    const gateStats = worker.gate.getStats();
    const pipelineStage: StreamTelemetry['pipelineStage'] =
      worker.publisherProcess && stream.status === 'LIVE'
        ? 'live'
        : worker.reconnectTimer || stream.status === 'RECONNECTING'
          ? 'reconnecting'
          : worker.publisherProcess
            ? 'starting'
            : 'producer-only';

    const telemetry: StreamTelemetry = {
      frame: worker.publisherFrame || worker.producerFrame,
      fps: worker.publisherFps || worker.producerFps,
      bitrateKbps: worker.publisherBitrateKbps || worker.video.bitrateKbps,
      speed: worker.publisherProcess ? worker.publisherSpeed : '1.00x (Playout)',
      encodedTimeSec: Math.round(worker.currentMediaTimelineSec * 10) / 10,
      sizeKb: worker.publisherSizeKb,
      updatedAt: new Date().toISOString(),
      playbackPositionSec: Math.round(worker.currentPlaybackPositionSec * 10) / 10,
      mediaTimelineSec: Math.round(worker.currentMediaTimelineSec * 10) / 10,
      loopCount: worker.loopCount,
      pipelineStage,
      inputFps: worker.producerFps,
      droppedFrames: worker.producerDropped,
      duplicatedFrames: worker.producerDuped,
      discontinuities: gateStats.discontinuities,
    };

    store.setTelemetry(worker.streamId, telemetry);
    this.emit('stream:telemetry', { streamId: worker.streamId, telemetry });
  }

  private async resolveReachableRtmpUrl(
    streamId: string,
    rawRtmpUrl: string,
    secretKey: string,
  ): Promise<string> {
    const parsed = new URL(rawRtmpUrl);
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'rtmps:' ? 443 : 1935;

    const reachable = await probeTcpReachable(parsed.hostname, port, 2800);
    if (reachable) {
      return rawRtmpUrl;
    }

    const fallbackRtmps = toYoutubeRtmpsFallback(rawRtmpUrl);
    if (fallbackRtmps) {
      const rtmpsParsed = new URL(fallbackRtmps);
      const rtmpsReachable = await probeTcpReachable(rtmpsParsed.hostname, 443, 3000);
      if (rtmpsReachable) {
        this.appendLog(
          streamId,
          'warn',
          `Outbound RTMP port 1935 is blocked on this server; automatically upgrading YouTube ingest to encrypted RTMPS (port 443): ${fallbackRtmps}`,
        );
        store.updateStream(streamId, {
          rtmpUrl: fallbackRtmps,
          destinationFingerprint: computeDestinationFingerprint(fallbackRtmps, secretKey),
        });
        this.emitStreamUpdate(streamId);
        return fallbackRtmps;
      }
    }

    throw Object.assign(
      new Error(
        `Cannot reach ${parsed.hostname}:${port} (connection timed out). ${
          port === 1935
            ? 'Outbound port 1935 is blocked on this network; use encrypted RTMPS (rtmps://a.rtmps.youtube.com/live2) on port 443.'
            : 'Verify the RTMP server hostname and port.'
        }`,
      ),
      { statusCode: 502 },
    );
  }

  public async startStream(streamId: string): Promise<StreamConfigPublic> {
    if (this.startingIds.has(streamId) || this.workers.has(streamId)) {
      throw Object.assign(new Error('This stream already has an active broadcast worker.'), {
        statusCode: 409,
      });
    }

    this.startingIds.add(streamId);
    try {
      const stream = store.getStreamById(streamId);
      if (!stream) {
        throw new Error('Stream configuration not found.');
      }

      const rtmpCheck = validateRtmpUrl(stream.rtmpUrl);
      if (!rtmpCheck.valid || !rtmpCheck.normalized) {
        throw Object.assign(new Error(rtmpCheck.error || 'Invalid RTMP URL.'), { statusCode: 400 });
      }

      if (!stream.encryptedStreamKey) {
        throw Object.assign(new Error('YouTube Stream Key is not configured for this stream.'), {
          statusCode: 400,
        });
      }

      let secretKey = '';
      try {
        secretKey = decryptSecret(stream.encryptedStreamKey);
      } catch {
        throw Object.assign(
          new Error('Failed to decrypt saved stream key. Please re-enter your YouTube Stream Key.'),
          { statusCode: 400 },
        );
      }

      if (!stream.videoId) {
        throw Object.assign(new Error('Please select or upload a video before starting the broadcast.'), {
          statusCode: 400,
        });
      }

      let video = store.getVideoById(stream.videoId);
      if (!video) {
        throw Object.assign(new Error('Selected video was not found in the library.'), { statusCode: 404 });
      }

      const videoPath = resolveSafeVideoPath(video.storedFilename);
      if (!fs.existsSync(videoPath)) {
        throw Object.assign(new Error('Video file is missing from server storage.'), { statusCode: 404 });
      }

      // Backfill track-level A/V durations, VFR, keyframe interval, and rotation metadata for pre-existing library assets
      if (
        video.videoDurationSec === undefined ||
        video.keyframeIntervalSec === undefined ||
        video.isVfr === undefined ||
        video.hasDisplayRotation === undefined
      ) {
        try {
          const meta = await probeVideoFile(videoPath);
          const refreshed = store.updateVideo(video.id, {
            durationSec: meta.durationSec,
            width: meta.width,
            height: meta.height,
            fps: meta.fps,
            bitrateKbps: meta.bitrateKbps || video.bitrateKbps,
            videoDurationSec: meta.videoDurationSec,
            audioDurationSec: meta.audioDurationSec,
            isVfr: meta.isVfr,
            keyframeIntervalSec: meta.keyframeIntervalSec,
            hasDisplayRotation: meta.hasDisplayRotation,
          });
          if (refreshed) {
            video = refreshed;
            this.emit('videos:updated', store.getVideos());
          }
        } catch {
          // Proceed with stored metadata if quick reprobe fails
        }
      }

      if (stream.destinationFingerprint) {
        for (const active of this.workers.values()) {
          if (active.destinationFingerprint === stream.destinationFingerprint) {
            throw Object.assign(
              new Error('Another active stream is already broadcasting to this YouTube stream key.'),
              { statusCode: 409 },
            );
          }
        }
      }

      const effectiveRtmpUrl = await this.resolveReachableRtmpUrl(
        streamId,
        rtmpCheck.normalized,
        secretKey,
      );

      // Re-check single worker invariant right after async network probe
      if (this.workers.has(streamId) || this.isShuttingDown) {
        throw Object.assign(new Error('This stream already has an active broadcast worker.'), {
          statusCode: 409,
        });
      }

      const now = new Date().toISOString();
      const sessionId = `sess_${crypto.randomUUID().slice(0, 10)}`;

      const savedPos = stream.playbackPositionSec ?? 0;
      const startOffsetSec = normalizeLoopStartOffset(savedPos, video.durationSec, stream.loop);
      const sessionBaseTimelineOffsetSec = stream.mediaTimelineSec ?? 0;

      store.setTelemetry(streamId, null);
      store.updateStream(streamId, {
        status: 'CONNECTING',
        desiredState: 'running',
        startedAt: now,
        lastLiveAt: stream.lastLiveAt ?? null,
        lastError: null,
        reconnectCount: 0,
        pid: null,
      });

      store.addHistorySession({
        id: sessionId,
        streamId: stream.id,
        streamTitle: stream.title,
        videoId: video.id,
        videoName: video.originalName,
        rtmpUrl: effectiveRtmpUrl,
        quality: stream.quality,
        loop: stream.loop,
        startedAt: now,
        endedAt: null,
        durationSec: 0,
        reconnects: 0,
        finalStatus: 'CONNECTING',
        stopReason: 'Connecting to ingest server',
      });

      const gate = new MpegTsKeyframeGate({
        onDiscontinuity: (msg) => {
          this.appendLog(streamId, 'warn', msg);
        },
      });

      const worker: ActiveWorker = {
        streamId,
        sessionId,
        video,
        videoPath,
        rtmpBaseUrl: effectiveRtmpUrl,
        secretKey,
        destinationFingerprint: computeDestinationFingerprint(effectiveRtmpUrl, secretKey),

        producerProcess: null,
        publisherProcess: null,
        publisherSpawning: false,
        gate,

        startOffsetSec,
        sessionBaseTimelineOffsetSec,
        producerWrapRolloverSec: 0,
        producerTsOffsetSec: 0,
        producerIsTailPass: startOffsetSec >= 0.5,
        baseTimelineOffsetSec: sessionBaseTimelineOffsetSec,
        currentPlaybackPositionSec: startOffsetSec,
        currentMediaTimelineSec: sessionBaseTimelineOffsetSec,
        loopCount: video.durationSec > 0 ? Math.floor(startOffsetSec / video.durationSec) + 1 : 1,

        concatManifestPath: null,
        loopDurationSec: video.durationSec,
        producerStderrBuffer: '',
        producerLastErrorLine: null,
        producerFrame: 0,
        producerFps: 0,
        producerDropped: 0,
        producerDuped: 0,
        producerLastAdvanceAtMs: Date.now(),
        producerStartedAtMs: Date.now(),
        producerSampleAtMs: Date.now(),
        producerSampleFrame: 0,
        producerSampleEncodedSec: 0,
        producerCompletedSinglePlay: false,
        producerSlowWarned: false,
        producerIsPassthrough: false,
        producerAdapting: false,
        producerActiveResolution: null,
        publisherNeedsAdaptationReconnect: false,
        effectiveProducerFps: stream.fps,
        slowEncodeStreak: 0,
        cpuFallbackLevel: 0,

        publisherStderrBuffer: '',
        publisherLastErrorLine: null,
        publisherFrame: 0,
        publisherSizeKb: 0,
        publisherBitrateKbps: 0,
        publisherFps: 0,
        publisherEncodedTimeSec: 0,
        publisherSpeed: '0x',
        publisherLastAdvanceAtMs: Date.now(),
        publisherConnectedAtMs: Date.now(),

        stopping: false,
        hasBeenLive: false,
        tcpConnected: false,
        reconnectAttempt: 0,
        producerRestartAttempt: 0,
        reconnectTimer: null,
        producerRestartTimer: null,
        watchdogTimer: null,
        persistTimer: null,
      };

      this.workers.set(streamId, worker);
      this.emitStreamUpdate(streamId);
      this.emitHistoryUpdate();

      this.startWorkerWatchdogAndPersistence(worker);
      this.spawnProducer(worker);
      this.spawnPublisher(worker);

      const updated = store.getStreamById(streamId)!;
      return store.toPublicStream(updated);
    } finally {
      this.startingIds.delete(streamId);
    }
  }

  private clearWorkerTimers(worker: ActiveWorker): void {
    if (worker.watchdogTimer) {
      clearInterval(worker.watchdogTimer);
      worker.watchdogTimer = null;
    }
    if (worker.persistTimer) {
      clearInterval(worker.persistTimer);
      worker.persistTimer = null;
    }
    if (worker.reconnectTimer) {
      clearTimeout(worker.reconnectTimer);
      worker.reconnectTimer = null;
    }
    if (worker.producerRestartTimer) {
      clearTimeout(worker.producerRestartTimer);
      worker.producerRestartTimer = null;
    }
  }

  private startWorkerWatchdogAndPersistence(worker: ActiveWorker): void {
    worker.persistTimer = setInterval(() => {
      if (worker.stopping || this.isShuttingDown) return;
      store.updateStreamPlaybackState(
        worker.streamId,
        worker.currentPlaybackPositionSec,
        worker.currentMediaTimelineSec,
        true,
      );
    }, POSITION_PERSIST_INTERVAL_MS);
    worker.persistTimer.unref();

    worker.watchdogTimer = setInterval(() => {
      if (worker.stopping || this.isShuttingDown) return;
      const now = Date.now();

      // 1. Check Producer freeze (decoder/encoder stopped advancing)
      if (isChildAlive(worker.producerProcess)) {
        const producerIdleMs = now - worker.producerLastAdvanceAtMs;
        if (producerIdleMs > PRODUCER_FREEZE_TIMEOUT_MS) {
          const msg = `Media playout producer froze for ${Math.round(producerIdleMs / 1000)}s without frame advancement.`;
          worker.producerLastErrorLine = msg;
          this.appendLog(
            worker.streamId,
            'warn',
            `${msg} Relaunching playout engine at ${worker.currentPlaybackPositionSec.toFixed(1)}s...`,
          );
          terminateProcess(worker.producerProcess, 1500, false);
        }
      }

      // 2. Check Publisher RTMP stall / freeze (ONLY kills Stage 2 Output; Producer stays alive!)
      if (isChildAlive(worker.publisherProcess)) {
        const pubIdleMs = now - worker.publisherLastAdvanceAtMs;
        const limitMs = worker.hasBeenLive
          ? PUBLISHER_STALL_TIMEOUT_MS
          : PUBLISHER_HANDSHAKE_TIMEOUT_MS;
        if (pubIdleMs > limitMs) {
          const msg = `RTMP output stalled for ${Math.round(pubIdleMs / 1000)}s without output progress.`;
          worker.publisherLastErrorLine = msg;
          this.appendLog(
            worker.streamId,
            'warn',
            `${msg} Reconnecting RTMP output while keeping video playout continuous...`,
          );
          worker.gate.detachSink();
          terminateProcess(worker.publisherProcess, 1200, true);
        }
      }
    }, WATCHDOG_INTERVAL_MS);
    worker.watchdogTimer.unref();
  }

  private cleanupConcatManifest(worker: ActiveWorker): void {
    if (worker.concatManifestPath) {
      try {
        fs.unlinkSync(worker.concatManifestPath);
      } catch {
        // ignore missing manifest
      }
      worker.concatManifestPath = null;
    }
  }

  private spawnProducer(worker: ActiveWorker): void {
    const stream = store.getStreamById(worker.streamId);
    if (!stream || worker.stopping || this.isShuttingDown) return;
    if (worker.producerProcess) return;

    const concurrentStreamsCount = Math.max(
      this.workers.size,
      store.getStoredStreams().filter((s) => s.desiredState === 'running').length,
      1,
    );

    // When looping MP4s with mismatched video/audio durations, trimming each loop cycle via concat
    // `inpoint 0` / `outpoint min(v,a)-0.04` eliminates 400-1000ms stalls at every loop seam.
    const vDur = worker.video.videoDurationSec ?? worker.video.durationSec ?? 0;
    const aDur = worker.video.audioDurationSec ?? vDur;
    const hasAvMismatch =
      worker.video.hasAudio &&
      vDur > 0.3 &&
      aDur > 0.3 &&
      Math.abs(vDur - aDur) > 0.06;

    let manifestPath: string | null = null;
    if (stream.loop && worker.startOffsetSec < 0.5 && hasAvMismatch) {
      const alignedOutpointSec = Math.max(0.25, Math.min(vDur, aDur) - 0.04);
      const targetManifest = path.join(DATA_DIR, `.loop_${worker.streamId}.txt`);
      const escapedVideo = worker.videoPath.replace(/'/g, "'\\''");
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(
          targetManifest,
          `file '${escapedVideo}'\ninpoint 0\noutpoint ${alignedOutpointSec.toFixed(3)}\n`,
          'utf8',
        );
        manifestPath = targetManifest;
        worker.concatManifestPath = targetManifest;
        worker.loopDurationSec = alignedOutpointSec;
      } catch {
        manifestPath = null;
        worker.loopDurationSec = worker.video.durationSec;
      }
    } else {
      this.cleanupConcatManifest(worker);
      worker.loopDurationSec = worker.video.durationSec;
    }

    worker.gate.resetForNewProducer();
    const {
      args,
      width,
      height,
      fps: effectiveFps,
      fitMode,
      targetKbps,
      passthrough,
      isTailPass,
      usedAlignedConcat,
      downgradedReason,
    } = buildProducerArgs(
      stream,
      worker.video,
      worker.videoPath,
      worker.startOffsetSec,
      worker.producerTsOffsetSec,
      concurrentStreamsCount,
      worker.cpuFallbackLevel,
      manifestPath,
    );
    worker.producerIsTailPass = isTailPass;
    worker.producerIsPassthrough = passthrough;
    worker.effectiveProducerFps = effectiveFps;
    worker.producerActiveResolution = `${width}x${height}`;
    worker.producerAdapting = false;
    worker.slowEncodeStreak = 0;

    if (downgradedReason) {
      this.appendLog(worker.streamId, 'warn', downgradedReason);
    }
    if (usedAlignedConcat && hasAvMismatch) {
      this.appendLog(
        worker.streamId,
        'info',
        `Detected A/V track duration mismatch (${vDur.toFixed(2)}s video vs ${aDur.toFixed(2)}s audio). Using synced concat loop (${worker.loopDurationSec.toFixed(2)}s cycle) to prevent loop-seam buffering.`,
      );
    }

    const seekNote = isTailPass
      ? ` · Tail resume at ${worker.startOffsetSec.toFixed(1)}s before seamless loop`
      : '';

    this.appendLog(
      worker.streamId,
      'info',
      passthrough
        ? `Starting lossless 9:16 portrait passthrough (${width}x${height} · ~${targetKbps} kbps · ${effectiveFps} FPS · ${
            stream.loop ? 'Infinite Loop' : 'Play Once'
          }${seekNote})`
        : `Starting continuous Vertical 9:16 CBR playout (${width}x${height} · ${targetKbps} kbps CBR · Fit: ${fitMode.toUpperCase()} · ${effectiveFps} FPS · ${
            stream.loop ? 'Infinite Loop' : 'Play Once'
          }${seekNote})`,
    );

    const proc = spawn('ffmpeg', args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    worker.producerProcess = proc;
    worker.producerStderrBuffer = '';
    worker.producerLastErrorLine = null;
    worker.producerFrame = 0;
    worker.producerDropped = 0;
    worker.producerDuped = 0;
    worker.producerCompletedSinglePlay = false;
    worker.producerSlowWarned = false;
    const startedNow = Date.now();
    worker.producerLastAdvanceAtMs = startedNow;
    worker.producerStartedAtMs = startedNow;
    worker.producerSampleAtMs = startedNow;
    worker.producerSampleFrame = 0;
    worker.producerSampleEncodedSec = 0;

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (worker.producerProcess !== proc || worker.stopping) return;
      worker.gate.pushChunk(chunk);
      this.updateContinuousClock(worker);
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      if (worker.producerProcess !== proc) return;
      this.handleProducerStderr(worker, chunk.toString('utf8'));
    });

    proc.on('error', (err) => {
      if (worker.producerProcess !== proc) return;
      const msg = `Playout FFmpeg spawn error: ${err.message}`;
      worker.producerLastErrorLine = msg;
      this.appendLog(worker.streamId, 'error', msg);
    });

    proc.on('close', (code, signal) => {
      if (worker.producerProcess !== proc) return;
      this.handleProducerExit(worker, code, signal);
    });
  }

  private handleProducerStderr(worker: ActiveWorker, text: string): void {
    worker.producerStderrBuffer += text;
    if (worker.producerStderrBuffer.length > MAX_STDERR_BUFFER_CHARS) {
      worker.producerStderrBuffer = worker.producerStderrBuffer.slice(-4096);
    }
    const lines = worker.producerStderrBuffer.split(/[\r\n]+/);
    worker.producerStderrBuffer = lines.pop() ?? '';

    for (const rawLine of lines) {
      const sanitized = sanitizeLogText(rawLine.trim(), [worker.secretKey]);
      if (!sanitized) continue;

      const prog = parseFfmpegProgress(sanitized);
      if (prog) {
        if (prog.frame > worker.producerFrame || prog.encodedTimeSec > 0) {
          const now = Date.now();
          if (prog.frame > worker.producerFrame) {
            worker.producerLastAdvanceAtMs = now;
            if (now - worker.producerStartedAtMs > 60_000) {
              worker.producerRestartAttempt = 0;
              worker.producerLastErrorLine = null;
              worker.producerSlowWarned = false;
            }
          }
          worker.producerFrame = prog.frame;
          worker.producerFps = prog.fps;
          worker.producerDropped = prog.drop;
          worker.producerDuped = prog.dup;

          const streamCfg = store.getStreamById(worker.streamId);
          const targetFps = worker.effectiveProducerFps || streamCfg?.fps || 30;
          const wallDeltaSec = (now - worker.producerSampleAtMs) / 1000;

          // Evaluate rolling instantaneous FPS/speed over >= 2s windows (cumulative prog.fps masks later stalls!)
          if (streamCfg && wallDeltaSec >= 2.0) {
            const frameDelta = prog.frame - worker.producerSampleFrame;
            const instFps = frameDelta / wallDeltaSec;
            const encodedDeltaSec = prog.encodedTimeSec - worker.producerSampleEncodedSec;
            const instSpeed =
              encodedDeltaSec > 0
                ? encodedDeltaSec / wallDeltaSec
                : instFps / Math.max(1, targetFps);

            worker.producerSampleAtMs = now;
            worker.producerSampleFrame = prog.frame;
            worker.producerSampleEncodedSec = prog.encodedTimeSec;

            if (now - worker.producerStartedAtMs > 12_000 && instFps > 0.5) {
              if (instSpeed < 0.92) {
                // Step down quickly on severe starvation (< 0.45x, e.g. 3 fps on 60fps), steadily on mild overload
                worker.slowEncodeStreak += instSpeed < 0.45 ? 2 : 1;
                if (!worker.producerSlowWarned) {
                  worker.producerSlowWarned = true;
                  this.appendLog(
                    worker.streamId,
                    'warn',
                    `Instantaneous encode speed (${instFps.toFixed(1)} fps · ${instSpeed.toFixed(2)}x) dropped below 0.92x real-time on this CPU.`,
                  );
                }
                if (
                  !worker.producerIsPassthrough &&
                  !worker.producerAdapting &&
                  worker.cpuFallbackLevel < 3 &&
                  worker.slowEncodeStreak >= 4 &&
                  worker.producerProcess
                ) {
                  worker.producerAdapting = true;
                  worker.cpuFallbackLevel = (worker.cpuFallbackLevel + 1) as 0 | 1 | 2 | 3;
                  this.appendLog(
                    worker.streamId,
                    'warn',
                    `Sustained real-time CPU bottleneck (${instFps.toFixed(1)}/${targetFps} fps · ${instSpeed.toFixed(2)}x). Automatically stepping down encoding tier to eliminate buffering...`,
                  );
                  terminateProcess(worker.producerProcess, 1500, false);
                } else if (
                  worker.cpuFallbackLevel >= 3 &&
                  worker.slowEncodeStreak === 6 &&
                  IS_EPHEMERAL_SANDBOX
                ) {
                  this.appendLog(
                    worker.streamId,
                    'warn',
                    `Container CPU is severely throttled by the preview sandbox (${instSpeed.toFixed(2)}x even at 360p). Deploy on an always-on host (Fly.io, Railway, Render, or a VPS) or upload a native 9:16 H.264/AAC MP4 for <2% CPU passthrough.`,
                  );
                }
              } else if (instSpeed >= 0.97) {
                worker.slowEncodeStreak = Math.max(0, worker.slowEncodeStreak - 1);
              }
            }
          }
          this.updateContinuousClock(worker, prog.encodedTimeSec);
          if (!worker.publisherProcess) {
            this.emitCompositeTelemetry(worker);
          }
        }
        continue;
      }

      const lower = sanitized.toLowerCase();
      if (
        lower.includes('error') ||
        lower.includes('invalid') ||
        lower.includes('no such file') ||
        lower.includes('could not')
      ) {
        worker.producerLastErrorLine = sanitized;
        this.appendLog(worker.streamId, 'error', `[Playout] ${sanitized}`);
      } else if (lower.includes('warning') && !lower.includes('non-monotonous')) {
        this.appendLog(worker.streamId, 'warn', `[Playout] ${sanitized}`);
      }
    }
  }

  private handleProducerExit(
    worker: ActiveWorker,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    worker.producerProcess = null;
    if (this.isShuttingDown || worker.stopping) return;

    const stream = store.getStreamById(worker.streamId);
    if (!stream) return;

    if (!stream.loop && code === 0) {
      worker.producerCompletedSinglePlay = true;
      store.updateStreamPlaybackState(
        worker.streamId,
        worker.video.durationSec || worker.currentPlaybackPositionSec,
        worker.currentMediaTimelineSec,
        true,
      );
      this.appendLog(worker.streamId, 'info', 'Single-play media reached end of file. Flushing output...');
      if (worker.publisherProcess?.stdin && !worker.publisherProcess.stdin.destroyed) {
        worker.publisherProcess.stdin.end();
      } else {
        void this.finalizeWorkerStopped(worker, 'COMPLETED', 'Single-play video finished');
      }
      return;
    }

    // Compute strictly monotonic Stage 1 PTS offset (clear both final video and AAC audio frame tails)
    const gateStats = worker.gate.getStats();
    const frameStepSec = Math.max(0.1, 2 / (worker.effectiveProducerFps || stream.fps));
    if (gateStats.lastVideoPtsSec !== null || gateStats.unwrappedElapsedSec > 0) {
      worker.producerWrapRolloverSec += gateStats.wrapOffsetSec;
      const prevEndInEpoch =
        gateStats.lastVideoPtsSec !== null
          ? gateStats.lastVideoPtsSec
          : worker.producerTsOffsetSec + Math.max(0, gateStats.unwrappedElapsedSec - gateStats.wrapOffsetSec);
      let nextProducerTsOffset =
        Math.max(
          worker.producerTsOffsetSec + Math.max(0, gateStats.unwrappedElapsedSec - gateStats.wrapOffsetSec),
          prevEndInEpoch,
        ) + frameStepSec;
      if (nextProducerTsOffset >= TS_PTS_WRAP_SEC) {
        const wraps = Math.floor(nextProducerTsOffset / TS_PTS_WRAP_SEC);
        worker.producerWrapRolloverSec += wraps * TS_PTS_WRAP_SEC;
        nextProducerTsOffset -= wraps * TS_PTS_WRAP_SEC;
      }
      worker.producerTsOffsetSec = nextProducerTsOffset;
    }

    // Phase 1 tail pass completed cleanly at EOF -> immediately launch Phase 2 infinite loop with zero output drop
    if (stream.loop && worker.producerIsTailPass && code === 0) {
      worker.startOffsetSec = 0;
      worker.producerIsTailPass = false;
      worker.producerRestartAttempt = 0;
      worker.baseTimelineOffsetSec = worker.currentMediaTimelineSec;
      store.updateStreamPlaybackState(
        worker.streamId,
        0,
        worker.currentMediaTimelineSec,
        true,
      );
      this.appendLog(
        worker.streamId,
        'info',
        `Resume tail finished cleanly at EOF (timeline ${worker.currentMediaTimelineSec.toFixed(1)}s). Switching seamlessly to infinite loop without dropping RTMP output...`,
      );
      this.spawnProducer(worker);
      return;
    }

    // Seamless CPU step-down respawn -> switch playout profile at saved offset; refresh Stage 2 FLV header cleanly if resolution changed
    if (worker.producerAdapting) {
      worker.producerAdapting = false;
      worker.startOffsetSec = normalizeLoopStartOffset(
        worker.currentPlaybackPositionSec,
        worker.loopDurationSec || worker.video.durationSec,
        stream.loop,
      );
      worker.baseTimelineOffsetSec = worker.currentMediaTimelineSec;
      store.updateStreamPlaybackState(
        worker.streamId,
        worker.startOffsetSec,
        worker.currentMediaTimelineSec,
        true,
      );

      const cpuCount = getEffectiveCpuCount();
      const concurrentStreamsCount = Math.max(
        this.workers.size,
        store.getStoredStreams().filter((s) => s.desiredState === 'running').length,
        1,
      );
      const nextProfile = resolveSafeTranscodeProfile(
        stream.quality,
        stream.fps,
        cpuCount,
        concurrentStreamsCount,
        worker.cpuFallbackLevel,
        worker.video,
      );
      const nextRes = `${nextProfile.profile.width}x${nextProfile.profile.height}`;
      const resolutionChanged =
        worker.producerActiveResolution !== null && worker.producerActiveResolution !== nextRes;

      if (resolutionChanged && isChildAlive(worker.publisherProcess)) {
        worker.publisherNeedsAdaptationReconnect = true;
        worker.gate.detachSink();
        terminateProcess(worker.publisherProcess, 1200, true);
      }

      this.spawnProducer(worker);
      return;
    }

    // Unexpected producer exit: preserve current playback position & monotonic timeline!
    worker.startOffsetSec = normalizeLoopStartOffset(
      worker.currentPlaybackPositionSec,
      worker.video.durationSec,
      stream.loop,
    );
    worker.baseTimelineOffsetSec = worker.currentMediaTimelineSec;
    store.updateStreamPlaybackState(
      worker.streamId,
      worker.startOffsetSec,
      worker.currentMediaTimelineSec,
      true,
    );

    const errText =
      worker.producerLastErrorLine ||
      `Media playout exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`;

    const missingSourceFile = !fs.existsSync(worker.videoPath);
    const settings = store.getSettings();
    const unlimited247 = stream.autoReconnect && settings.maxReconnectAttempts === 0;

    worker.producerRestartAttempt += 1;
    if (missingSourceFile || (!unlimited247 && worker.producerRestartAttempt > 10 && !worker.hasBeenLive)) {
      void this.finalizeWorkerError(
        worker,
        missingSourceFile ? 'Video file is missing from server storage.' : errText,
      );
      return;
    }

    const delayMs =
      worker.producerRestartAttempt <= 2
        ? 250
        : Math.min(15_000, 1000 * Math.min(worker.producerRestartAttempt - 1, 15));
    this.appendLog(
      worker.streamId,
      'warn',
      `${errText} Restarting playout engine seamlessly at ${worker.startOffsetSec.toFixed(1)}s in ${delayMs < 1000 ? `${delayMs}ms` : `${Math.round(delayMs / 1000)}s`}...`,
    );

    worker.producerRestartTimer = setTimeout(() => {
      worker.producerRestartTimer = null;
      if (!worker.stopping && !this.isShuttingDown) {
        this.spawnProducer(worker);
      }
    }, delayMs);
  }

  private spawnPublisher(worker: ActiveWorker): void {
    const stream = store.getStreamById(worker.streamId);
    if (!stream || worker.stopping || this.isShuttingDown) return;
    if (worker.publisherProcess || worker.publisherSpawning) return;

    worker.publisherSpawning = true;
    try {
      const gateStats = worker.gate.getStats();
      // Stage 1 carries producerTsOffsetSec natively inside MPEG-TS timestamps; Stage 2 adds only session baseline + wraps.
      const timelineOffsetSec =
        worker.sessionBaseTimelineOffsetSec + worker.producerWrapRolloverSec + gateStats.wrapOffsetSec;
      const rtmpDestination = `${worker.rtmpBaseUrl}/${worker.secretKey}`;
      const args = buildPublisherArgs(timelineOffsetSec, rtmpDestination);

      this.appendLog(
        worker.streamId,
        'info',
        `Connecting RTMP output -> ${worker.rtmpBaseUrl}/***MASKED_KEY*** (timeline ${worker.currentMediaTimelineSec.toFixed(1)}s, media pos ${worker.currentPlaybackPositionSec.toFixed(1)}s)`,
      );

      const proc = spawn('ffmpeg', args, {
        shell: false,
        stdio: ['pipe', 'ignore', 'pipe'],
      });

      worker.publisherProcess = proc;
      worker.publisherStderrBuffer = '';
      worker.publisherLastErrorLine = null;
      worker.publisherFrame = 0;
      worker.publisherSizeKb = 0;
      worker.publisherBitrateKbps = 0;
      worker.publisherFps = 0;
      worker.publisherEncodedTimeSec = 0;
      worker.publisherSpeed = '0x';
      worker.tcpConnected = false;
      worker.publisherLastAdvanceAtMs = Date.now();
      worker.publisherConnectedAtMs = Date.now();

      store.updateStream(worker.streamId, {
        pid: proc.pid ?? worker.producerProcess?.pid ?? null,
      });
      this.emitStreamUpdate(worker.streamId);

      // Ignore transient EPIPE on stdin write when RTMP socket closes mid-write
      proc.stdin?.on('error', () => {});

      if (proc.stdin) {
        worker.gate.attachSink({
          writable: proc.stdin,
          onAttachedKeyframe: ({ unwrappedTimelineSec }) => {
            if (worker.publisherProcess !== proc || worker.stopping) return;
            worker.publisherLastAdvanceAtMs = Date.now();
            const attachedTimelineSec =
              worker.sessionBaseTimelineOffsetSec +
              worker.producerWrapRolloverSec +
              worker.producerTsOffsetSec +
              unwrappedTimelineSec;
            this.appendLog(
              worker.streamId,
              'info',
              `Output attached cleanly at live keyframe (media pos ${worker.currentPlaybackPositionSec.toFixed(1)}s · timeline ${attachedTimelineSec.toFixed(1)}s).`,
            );
          },
          onBackpressureStall: (bufferedBytes) => {
            if (worker.publisherProcess !== proc || worker.stopping) return;
            const mb = (bufferedBytes / (1024 * 1024)).toFixed(1);
            worker.publisherLastErrorLine = `RTMP output socket blocked (${mb} MB backpressure).`;
            this.appendLog(
              worker.streamId,
              'warn',
              `Detected RTMP ingest socket backpressure (${mb} MB queued). Resetting output publisher without interrupting video playout...`,
            );
            worker.gate.detachSink();
            terminateProcess(proc, 1200, true);
          },
        });
      }

      proc.stderr?.on('data', (chunk: Buffer) => {
        if (worker.publisherProcess !== proc) return;
        this.handlePublisherStderr(worker, chunk.toString('utf8'));
      });

      proc.on('error', (err) => {
        if (worker.publisherProcess !== proc) return;
        const msg = `Publisher FFmpeg spawn error: ${err.message}`;
        worker.publisherLastErrorLine = msg;
        this.appendLog(worker.streamId, 'error', msg);
      });

      proc.on('close', (code, signal) => {
        if (worker.publisherProcess !== proc) return;
        worker.gate.detachSink();
        this.handlePublisherExit(worker, code, signal);
      });
    } finally {
      worker.publisherSpawning = false;
    }
  }

  private handlePublisherStderr(worker: ActiveWorker, text: string): void {
    worker.publisherStderrBuffer += text;
    if (worker.publisherStderrBuffer.length > MAX_STDERR_BUFFER_CHARS) {
      worker.publisherStderrBuffer = worker.publisherStderrBuffer.slice(-4096);
    }
    const lines = worker.publisherStderrBuffer.split(/[\r\n]+/);
    worker.publisherStderrBuffer = lines.pop() ?? '';

    for (const rawLine of lines) {
      const sanitized = sanitizeLogText(rawLine.trim(), [worker.secretKey]);
      if (!sanitized) continue;

      const prog = parseFfmpegProgress(sanitized);
      if (prog) {
        if (prog.frame > worker.publisherFrame || prog.sizeKb > worker.publisherSizeKb) {
          worker.publisherLastAdvanceAtMs = Date.now();
        }
        worker.publisherFrame = prog.frame;
        worker.publisherFps = prog.fps;
        worker.publisherSizeKb = prog.sizeKb;
        worker.publisherBitrateKbps = prog.bitrateKbps;
        worker.publisherEncodedTimeSec = prog.encodedTimeSec;
        worker.publisherSpeed = prog.speed;

        this.updateContinuousClock(worker);
        this.emitCompositeTelemetry(worker);

        const currentStream = store.getStreamById(worker.streamId);
        if (
          currentStream &&
          currentStream.status !== 'LIVE' &&
          !worker.stopping &&
          prog.frame > 0
        ) {
          worker.hasBeenLive = true;
          worker.reconnectAttempt = 0;
          worker.producerRestartAttempt = 0;
          const now = new Date().toISOString();
          store.updateStream(worker.streamId, {
            status: 'LIVE',
            lastLiveAt: now,
            lastError: null,
          });
          store.updateHistorySession(worker.sessionId, {
            finalStatus: 'LIVE',
            stopReason: 'Active broadcast',
          });
          this.appendLog(
            worker.streamId,
            'info',
            `RTMP stream confirmed LIVE (${prog.bitrateKbps} kbps @ ${prog.fps} fps · media pos ${worker.currentPlaybackPositionSec.toFixed(1)}s).`,
          );
          this.emitStreamUpdate(worker.streamId);
          this.emitHistoryUpdate();
        }
        continue;
      }

      const lower = sanitized.toLowerCase();
      if (lower.includes('successfully connected to')) {
        worker.tcpConnected = true;
        worker.publisherLastAdvanceAtMs = Date.now();
        this.appendLog(worker.streamId, 'info', sanitized);
      } else if (
        lower.includes('error') ||
        lower.includes('failed') ||
        lower.includes('refused') ||
        lower.includes('invalid') ||
        lower.includes('broken pipe') ||
        lower.includes('timed out') ||
        lower.includes('connection reset') ||
        lower.includes('end of file') ||
        lower.includes('unable to') ||
        lower.includes('could not') ||
        lower.includes('no such file') ||
        lower.includes('netstream')
      ) {
        worker.publisherLastErrorLine = sanitized;
        this.appendLog(worker.streamId, 'error', sanitized);
      } else if (lower.includes('warning') || lower.includes('deprecated')) {
        if (!lower.includes('non-monotonous')) {
          this.appendLog(worker.streamId, 'warn', sanitized);
        }
      } else if (
        lower.startsWith('output #0') ||
        lower.startsWith('stream mapping') ||
        lower.startsWith('stream #0:') ||
        lower.includes('starting connection attempt')
      ) {
        worker.publisherLastAdvanceAtMs = Date.now();
        this.appendLog(worker.streamId, 'info', sanitized);
      }
    }
  }

  private handlePublisherExit(
    worker: ActiveWorker,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    worker.publisherProcess = null;

    if (this.isShuttingDown) {
      return;
    }

    const stream = store.getStreamById(worker.streamId);
    if (!stream) {
      this.workers.delete(worker.streamId);
      return;
    }

    if (worker.stopping) {
      return;
    }

    if (worker.producerCompletedSinglePlay && !stream.loop && code === 0) {
      void this.finalizeWorkerStopped(worker, 'COMPLETED', 'Single-play video finished');
      return;
    }

    // Intentional Stage 2 refresh after CPU resolution step-down so YouTube receives an updated FLV AVC sequence header
    if (worker.publisherNeedsAdaptationReconnect) {
      worker.publisherNeedsAdaptationReconnect = false;
      store.updateStreamPlaybackState(
        worker.streamId,
        worker.currentPlaybackPositionSec,
        worker.currentMediaTimelineSec,
        true,
      );
      this.appendLog(
        worker.streamId,
        'info',
        'Refreshing RTMP FLV video header cleanly for adapted resolution in 1.5s...',
      );
      this.schedulePublisherReconnect(worker, 1500);
      return;
    }

    // Persist exact current position immediately on output interruption
    store.updateStreamPlaybackState(
      worker.streamId,
      worker.currentPlaybackPositionSec,
      worker.currentMediaTimelineSec,
      true,
    );

    const rawError =
      worker.publisherLastErrorLine ||
      `RTMP output connection exited (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`;
    const friendlyError = formatFriendlyError(rawError, worker.tcpConnected, worker.rtmpBaseUrl);

    const settings = store.getSettings();
    const everConfirmedLive = worker.hasBeenLive || stream.lastLiveAt !== null;
    const unlimited247 = stream.autoReconnect && settings.maxReconnectAttempts === 0;
    const alreadyPublishing = isTransientAlreadyPublishingError(rawError);
    const immediateReject =
      !everConfirmedLive && isUnrecoverableAuthOrConfigError(rawError, worker.tcpConnected);
    const maxAttempts = unlimited247
      ? 0
      : everConfirmedLive
        ? settings.maxReconnectAttempts
        : Math.min(settings.maxReconnectAttempts || MAX_PRE_LIVE_RETRIES, MAX_PRE_LIVE_RETRIES);
    const canRetry =
      stream.autoReconnect &&
      !immediateReject &&
      (maxAttempts === 0 || worker.reconnectAttempt < maxAttempts);

    if (canRetry) {
      worker.reconnectAttempt += 1;
      const baseSec = everConfirmedLive ? 1 : settings.reconnectBaseDelaySec;
      const computedDelaySec = Math.min(
        everConfirmedLive ? 15 : 30,
        baseSec * Math.pow(2, Math.min(worker.reconnectAttempt - 1, 4)),
      );
      const delaySec = alreadyPublishing ? Math.max(8, computedDelaySec) : computedDelaySec;
      const nextReconnectCount = stream.reconnectCount + 1;

      store.updateStream(worker.streamId, {
        status: 'RECONNECTING',
        pid: worker.producerProcess?.pid ?? null,
        reconnectCount: nextReconnectCount,
        lastError: alreadyPublishing
          ? 'YouTube still releasing previous RTMP ingest session; waiting cleanly before reconnecting...'
          : friendlyError,
      });
      store.updateHistorySession(worker.sessionId, {
        reconnects: nextReconnectCount,
      });

      this.appendLog(
        worker.streamId,
        'warn',
        alreadyPublishing
          ? `YouTube ingest session still closing previous socket; continuing video playout and reconnecting in ${delaySec}s (attempt #${worker.reconnectAttempt})...`
          : `RTMP connection interrupted (${friendlyError}). Video playout continuing continuously; reconnecting output in ${delaySec}s (attempt #${worker.reconnectAttempt})...`,
      );
      this.emitStreamUpdate(worker.streamId);
      this.emitCompositeTelemetry(worker);
      this.emitHistoryUpdate();

      this.schedulePublisherReconnect(worker, delaySec * 1000);
      return;
    }

    void this.finalizeWorkerError(worker, friendlyError);
  }

  private schedulePublisherReconnect(worker: ActiveWorker, delayMs: number): void {
    if (worker.reconnectTimer) {
      clearTimeout(worker.reconnectTimer);
    }
    worker.reconnectTimer = setTimeout(() => {
      worker.reconnectTimer = null;
      void this.attemptPublisherReconnect(worker);
    }, delayMs);
  }

  private async attemptPublisherReconnect(worker: ActiveWorker): Promise<void> {
    if (worker.stopping || this.isShuttingDown || worker.publisherProcess || worker.publisherSpawning) {
      return;
    }

    const stream = store.getStreamById(worker.streamId);
    if (!stream || stream.desiredState !== 'running') {
      return;
    }

    try {
      const parsed = new URL(worker.rtmpBaseUrl);
      const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'rtmps:' ? 443 : 1935;
      const reachable = await probeTcpReachable(parsed.hostname, port, 2500);
      if (!reachable) {
        if (worker.stopping || this.isShuttingDown) return;
        const settings = store.getSettings();
        const unlimited247 = stream.autoReconnect && settings.maxReconnectAttempts === 0;
        const everConfirmedLive = worker.hasBeenLive || stream.lastLiveAt !== null;
        const maxAttempts = unlimited247
          ? 0
          : everConfirmedLive
            ? settings.maxReconnectAttempts
            : Math.min(settings.maxReconnectAttempts || MAX_PRE_LIVE_RETRIES, MAX_PRE_LIVE_RETRIES);
        if (maxAttempts !== 0 && worker.reconnectAttempt >= maxAttempts) {
          await this.finalizeWorkerError(
            worker,
            `Network unreachable to ${parsed.hostname}:${port} after ${worker.reconnectAttempt} attempts.`,
          );
          return;
        }
        worker.reconnectAttempt += 1;
        const retrySec = Math.min(30, 3 * Math.min(worker.reconnectAttempt, 10));
        this.appendLog(
          worker.streamId,
          'warn',
          `Ingest ${parsed.hostname}:${port} unreachable (temporary network outage). Playout clock advancing at ${worker.currentPlaybackPositionSec.toFixed(1)}s; retrying in ${retrySec}s (attempt #${worker.reconnectAttempt})...`,
        );
        this.schedulePublisherReconnect(worker, retrySec * 1000);
        return;
      }
    } catch {
      // proceed to spawn check
    }

    if (worker.stopping || this.isShuttingDown) return;

    // Ensure producer is running; if producer died silently, bring it up at saved offset first
    if (!worker.producerProcess && !worker.producerRestartTimer) {
      worker.startOffsetSec = normalizeLoopStartOffset(
        worker.currentPlaybackPositionSec,
        worker.video.durationSec,
        stream.loop,
      );
      worker.baseTimelineOffsetSec = worker.currentMediaTimelineSec;
      this.spawnProducer(worker);
    }

    this.spawnPublisher(worker);
  }

  private async finalizeWorkerStopped(
    worker: ActiveWorker,
    finalStatus: 'STOPPED' | 'COMPLETED',
    stopReason: string,
  ): Promise<void> {
    worker.stopping = true;
    worker.gate.detachSink();
    this.clearWorkerTimers(worker);
    this.cleanupConcatManifest(worker);

    await Promise.all([
      killProcessGracefully(worker.publisherProcess, 2500),
      killProcessGracefully(worker.producerProcess, 2500),
    ]);
    worker.publisherProcess = null;
    worker.producerProcess = null;

    this.workers.delete(worker.streamId);
    store.setTelemetry(worker.streamId, null);

    const stream = store.getStreamById(worker.streamId);
    const now = new Date().toISOString();
    const durationSec = stream?.startedAt
      ? Math.max(0, Math.round((Date.parse(now) - Date.parse(stream.startedAt)) / 1000))
      : 0;

    store.updateStream(worker.streamId, {
      status: 'OFFLINE',
      desiredState: 'stopped',
      pid: null,
      playbackPositionSec: 0,
      mediaTimelineSec: 0,
    });
    store.updateHistorySession(worker.sessionId, {
      endedAt: now,
      durationSec,
      reconnects: stream?.reconnectCount ?? 0,
      finalStatus,
      stopReason,
    });

    this.appendLog(
      worker.streamId,
      'info',
      finalStatus === 'COMPLETED'
        ? 'Video playback completed and stream ended cleanly.'
        : 'Broadcast stopped cleanly.',
    );
    this.emitStreamUpdate(worker.streamId);
    this.emitHistoryUpdate();
  }

  private async finalizeWorkerError(worker: ActiveWorker, friendlyError: string): Promise<void> {
    worker.stopping = true;
    worker.gate.detachSink();
    this.clearWorkerTimers(worker);
    this.cleanupConcatManifest(worker);

    await Promise.all([
      killProcessGracefully(worker.publisherProcess, 2500),
      killProcessGracefully(worker.producerProcess, 2500),
    ]);
    worker.publisherProcess = null;
    worker.producerProcess = null;

    this.workers.delete(worker.streamId);
    store.setTelemetry(worker.streamId, null);

    const stream = store.getStreamById(worker.streamId);
    const now = new Date().toISOString();
    const durationSec = stream?.startedAt
      ? Math.max(0, Math.round((Date.parse(now) - Date.parse(stream.startedAt)) / 1000))
      : 0;

    store.updateStream(worker.streamId, {
      status: 'ERROR',
      desiredState: 'stopped',
      pid: null,
      lastError: friendlyError,
    });
    store.updateHistorySession(worker.sessionId, {
      endedAt: now,
      durationSec,
      reconnects: stream?.reconnectCount ?? 0,
      finalStatus: 'ERROR',
      stopReason: friendlyError.slice(0, 180),
    });

    this.appendLog(worker.streamId, 'error', `Broadcast halted: ${friendlyError}`);
    this.emitStreamUpdate(worker.streamId);
    this.emitHistoryUpdate();
  }

  public async stopStream(streamId: string): Promise<StreamConfigPublic> {
    const stream = store.getStreamById(streamId);
    if (!stream) {
      throw new Error('Stream configuration not found.');
    }

    const worker = this.workers.get(streamId);
    if (!worker) {
      store.setTelemetry(streamId, null);
      const updated = store.updateStream(streamId, {
        status: 'OFFLINE',
        desiredState: 'stopped',
        pid: null,
        playbackPositionSec: 0,
        mediaTimelineSec: 0,
      })!;
      this.emitStreamUpdate(streamId);
      return store.toPublicStream(updated);
    }

    this.appendLog(streamId, 'info', 'Stopping broadcast playout & RTMP output...');
    await this.finalizeWorkerStopped(worker, 'STOPPED', 'Stopped by operator');

    const updated = store.getStreamById(streamId)!;
    return store.toPublicStream(updated);
  }

  public async restartStream(streamId: string): Promise<StreamConfigPublic> {
    const worker = this.workers.get(streamId);
    const resumePos = worker ? worker.currentPlaybackPositionSec : 0;
    const resumeTimeline = worker ? worker.currentMediaTimelineSec : 0;

    if (worker) {
      await this.stopStream(streamId);
      // Preserve position across explicit restart if same channel
      store.updateStreamPlaybackState(streamId, resumePos, resumeTimeline, true);
    }
    return this.startStream(streamId);
  }

  public shutdownForServerRestart(): void {
    this.isShuttingDown = true;
    if (this.supervisorTimer) {
      clearInterval(this.supervisorTimer);
      this.supervisorTimer = null;
    }
    for (const worker of this.workers.values()) {
      // Save latest playback position synchronously before container stops so recovery resumes seamlessly
      store.updateStreamPlaybackState(
        worker.streamId,
        worker.currentPlaybackPositionSec,
        worker.currentMediaTimelineSec,
        false,
      );
      worker.gate.detachSink();
      this.clearWorkerTimers(worker);
      this.cleanupConcatManifest(worker);
      terminateProcess(worker.publisherProcess, 1000, true);
      terminateProcess(worker.producerProcess, 1000, false);
    }
    try {
      store.flushSync();
    } catch {
      // ignore
    }
  }
}

export const streamManager = new StreamManager();
