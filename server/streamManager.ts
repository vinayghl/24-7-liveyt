import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { computeDestinationFingerprint, decryptSecret, sanitizeLogText } from './crypto.ts';
import { store, type StoredStreamRecord } from './store.ts';
import { resolveSafeVideoPath, validateRtmpUrl } from './validation.ts';
import type {
  StreamConfigPublic,
  StreamLogEntry,
  StreamTelemetry,
  VideoAsset,
} from '../src/types/streaming.ts';

interface ActiveWorker {
  streamId: string;
  sessionId: string;
  process: ChildProcess | null;
  stopping: boolean;
  hasBeenLive: boolean;
  tcpConnected: boolean;
  reconnectAttempt: number;
  reconnectTimer: NodeJS.Timeout | null;
  watchdogTimer: NodeJS.Timeout | null;
  lastActivityAtMs: number;
  lastErrorLine: string | null;
  secretKey: string;
  destinationFingerprint: string;
  stderrBuffer: string;
  rtmpBaseUrl: string;
}

const MAX_LOGS_PER_STREAM = 180;
const MAX_PRE_LIVE_RETRIES = 5;
const STREAM_STALL_TIMEOUT_MS = 45_000;

function parseDurationToSeconds(timeStr: string): number {
  const parts = timeStr.split(':');
  if (parts.length !== 3) return 0;
  const h = Number.parseFloat(parts[0]);
  const m = Number.parseFloat(parts[1]);
  const s = Number.parseFloat(parts[2]);
  if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s)) return 0;
  return Math.round((h * 3600 + m * 60 + s) * 10) / 10;
}

function parseFfmpegProgress(line: string): StreamTelemetry | null {
  if (!line.includes('frame=') && !line.includes('time=')) return null;

  const frameMatch = line.match(/frame=\s*(\d+)/);
  const fpsMatch = line.match(/fps=\s*([\d.]+)/);
  const sizeMatch = line.match(/(?:size|Lsize)=\s*(\d+)\s*kB/i);
  const timeMatch = line.match(/time=\s*(\d+:\d+:\d+(?:\.\d+)?)/);
  const bitrateMatch = line.match(/bitrate=\s*([\d.]+)\s*kbits\/s/i);
  const speedMatch = line.match(/speed=\s*([^\s]+)/);

  if (!frameMatch && !timeMatch) return null;

  return {
    frame: frameMatch ? Number.parseInt(frameMatch[1], 10) : 0,
    fps: fpsMatch ? Number.parseFloat(fpsMatch[1]) : 0,
    sizeKb: sizeMatch ? Number.parseInt(sizeMatch[1], 10) : 0,
    encodedTimeSec: timeMatch ? parseDurationToSeconds(timeMatch[1]) : 0,
    bitrateKbps: bitrateMatch ? Math.round(Number.parseFloat(bitrateMatch[1])) : 0,
    speed: speedMatch ? speedMatch[1] : '0x',
    updatedAt: new Date().toISOString(),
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

function isUnrecoverableAuthOrConfigError(message: string, tcpConnected: boolean): boolean {
  const lower = message.toLowerCase();
  if (
    lower.includes('netstream.publish.badname') ||
    lower.includes('already publishing') ||
    lower.includes('invalid argument') ||
    lower.includes('no such file') ||
    lower.includes('invalid data found') ||
    lower.includes('error number -13') ||
    lower.includes('403 forbidden') ||
    lower.includes('404 not found')
  ) {
    return true;
  }
  // If TCP/TLS connected to YouTube and YouTube immediately killed the stream during publish,
  // it is almost always an invalid or inactive stream key.
  if (tcpConnected && (lower.includes('error in the pull function') || lower.includes('input/output error'))) {
    return false; // allow up to MAX_PRE_LIVE_RETRIES, then present clear diagnostic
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

function buildFfmpegArgs(
  stream: StoredStreamRecord,
  video: VideoAsset,
  videoPath: string,
  rtmpDestination: string,
): { args: string[]; width: number; height: number; fitMode: 'blur' | 'crop' | 'stretch' } {
  const args: string[] = ['-hide_banner', '-loglevel', 'verbose', '-fflags', '+genpts', '-re'];

  if (stream.loop) {
    args.push('-stream_loop', '-1');
  }

  args.push('-i', videoPath);

  if (!video.hasAudio) {
    args.push('-re', '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
  }

  // Shorts-Only Vertical Streaming Mode: NEVER send horizontal 16:9 or raw copy.
  const effectiveQuality =
    stream.quality === '480p' || stream.quality === '720p' ? stream.quality : '1080p';
  const outW = effectiveQuality === '480p' ? 480 : effectiveQuality === '720p' ? 720 : 1080;
  const outH = effectiveQuality === '480p' ? 854 : effectiveQuality === '720p' ? 1280 : 1920;
  const videoBitrate =
    effectiveQuality === '1080p' ? '4500k' : effectiveQuality === '720p' ? '3000k' : '1800k';
  const bufSize =
    effectiveQuality === '1080p' ? '9000k' : effectiveQuality === '720p' ? '6000k' : '3600k';
  const gop = stream.fps * 2;
  const fitMode: 'blur' | 'crop' | 'stretch' =
    stream.verticalFitMode === 'crop' || stream.verticalFitMode === 'stretch'
      ? stream.verticalFitMode
      : 'blur';
  const preset = effectiveQuality === '1080p' || stream.fps === 60 ? 'superfast' : 'veryfast';

  if (fitMode === 'blur') {
    const bgW = 270;
    const bgH = 480;
    args.push(
      '-filter_complex',
      `[0:v]split=2[bg_src][fg_src];[bg_src]scale=${bgW}:${bgH}:force_original_aspect_ratio=increase,crop=${bgW}:${bgH},boxblur=12:2,scale=${outW}:${outH}:flags=bilinear[bg];[fg_src]scale=${outW}:${outH}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p[vout]`,
      '-map',
      '[vout]',
    );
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
        ? `scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},setsar=1,format=yuv420p`
        : `scale=${outW}:${outH},setsar=1,format=yuv420p`;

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

  args.push(
    '-c:v',
    'libx264',
    '-preset',
    preset,
    '-threads',
    '0',
    '-r',
    String(stream.fps),
    '-g',
    String(gop),
    '-keyint_min',
    String(gop),
    '-sc_threshold',
    '0',
    '-b:v',
    videoBitrate,
    '-maxrate',
    videoBitrate,
    '-bufsize',
    bufSize,
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-ar',
    '44100',
    '-avoid_negative_ts',
    'make_zero',
    '-max_muxing_queue_size',
    '1024',
    '-flvflags',
    'no_duration_filesize',
    '-f',
    'flv',
    rtmpDestination,
  );
  return { args, width: outW, height: outH, fitMode };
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
            'Broadcast supervisor detected stopped worker while 24/7 mode is active. Relaunching FFmpeg...',
          );
          void this.relaunchFromSupervisor(stream.id);
        }
      }
    }, 30_000);
    this.supervisorTimer.unref();
  }

  private async relaunchFromSupervisor(streamId: string): Promise<void> {
    if (this.startingIds.has(streamId) || this.workers.has(streamId) || this.isShuttingDown) {
      return;
    }
    this.startingIds.add(streamId);
    try {
      await this.startStream(streamId);
    } catch (err) {
      const statusCode =
        err && typeof err === 'object' && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 500;
      const message = err instanceof Error ? err.message : 'Failed to relaunch stream.';
      const isPermanentConfigError = statusCode === 400 || statusCode === 404 || statusCode === 409;
      store.updateStream(streamId, {
        status: isPermanentConfigError ? 'ERROR' : 'RECONNECTING',
        desiredState: isPermanentConfigError ? 'stopped' : 'running',
        pid: null,
        lastError: message,
      });
      this.appendLog(streamId, isPermanentConfigError ? 'error' : 'warn', message);
      this.emitStreamUpdate(streamId);
    } finally {
      this.startingIds.delete(streamId);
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
            ? 'Server restarted (auto-resuming)'
            : 'Server restarted unexpectedly',
        });
      }
    }

    const streams = store.getStoredStreams();
    for (const stream of streams) {
      if (stream.desiredState === 'running') {
        this.appendLog(
          stream.id,
          'info',
          'Server recovery detected active 24/7 broadcast configuration. Resuming worker...',
        );
        await this.relaunchFromSupervisor(stream.id);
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

    // Automatic fallback from blocked YouTube RTMP (port 1935) to encrypted RTMPS (port 443)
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
    const stream = store.getStreamById(streamId);
    if (!stream) {
      throw new Error('Stream configuration not found.');
    }

    if (this.workers.has(streamId)) {
      throw Object.assign(new Error('This stream already has an active broadcast worker.'), {
        statusCode: 409,
      });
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

    const video = store.getVideoById(stream.videoId);
    if (!video) {
      throw Object.assign(new Error('Selected video was not found in the library.'), { statusCode: 404 });
    }

    const videoPath = resolveSafeVideoPath(video.storedFilename);
    if (!fs.existsSync(videoPath)) {
      throw Object.assign(new Error('Video file is missing from server storage.'), { statusCode: 404 });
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

    const now = new Date().toISOString();
    const sessionId = `sess_${crypto.randomUUID().slice(0, 10)}`;

    store.setTelemetry(streamId, null);
    store.updateStream(streamId, {
      status: 'CONNECTING',
      desiredState: 'running',
      startedAt: now,
      lastLiveAt: null,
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

    const worker: ActiveWorker = {
      streamId,
      sessionId,
      process: null,
      stopping: false,
      hasBeenLive: false,
      tcpConnected: false,
      reconnectAttempt: 0,
      reconnectTimer: null,
      watchdogTimer: null,
      lastActivityAtMs: Date.now(),
      lastErrorLine: null,
      secretKey,
      destinationFingerprint: computeDestinationFingerprint(effectiveRtmpUrl, secretKey),
      stderrBuffer: '',
      rtmpBaseUrl: effectiveRtmpUrl,
    };

    this.workers.set(streamId, worker);
    this.emitStreamUpdate(streamId);
    this.emitHistoryUpdate();

    this.spawnFfmpegWorker(worker, effectiveRtmpUrl, video, videoPath);

    const updated = store.getStreamById(streamId)!;
    return store.toPublicStream(updated);
  }

  private clearWatchdog(worker: ActiveWorker): void {
    if (worker.watchdogTimer) {
      clearInterval(worker.watchdogTimer);
      worker.watchdogTimer = null;
    }
  }

  private spawnFfmpegWorker(
    worker: ActiveWorker,
    rtmpBaseUrl: string,
    video: VideoAsset,
    videoPath: string,
  ): void {
    const stream = store.getStreamById(worker.streamId);
    if (!stream || worker.stopping || this.isShuttingDown) return;

    this.clearWatchdog(worker);

    const rtmpDestination = `${rtmpBaseUrl}/${worker.secretKey}`;
    const { args, width, height, fitMode } = buildFfmpegArgs(stream, video, videoPath, rtmpDestination);

    this.appendLog(
      worker.streamId,
      'info',
      `Starting Vertical 9:16 FFmpeg broadcast (${width}x${height} Portrait · Fit: ${fitMode.toUpperCase()} · ${stream.fps} FPS · ${
        stream.loop ? 'Infinite Loop' : 'Play Once'
      }) -> ${rtmpBaseUrl}/***MASKED_KEY***`,
    );

    const proc = spawn('ffmpeg', args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    worker.process = proc;
    worker.lastErrorLine = null;
    worker.tcpConnected = false;
    worker.stderrBuffer = '';
    worker.lastActivityAtMs = Date.now();

    worker.watchdogTimer = setInterval(() => {
      if (worker.stopping || this.isShuttingDown || worker.process !== proc) return;
      const idleMs = Date.now() - worker.lastActivityAtMs;
      if (idleMs > STREAM_STALL_TIMEOUT_MS) {
        const stallMsg = `Ingest connection stalled for ${Math.round(idleMs / 1000)}s without frame progress.`;
        worker.lastErrorLine = stallMsg;
        this.appendLog(worker.streamId, 'warn', `${stallMsg} Resetting FFmpeg worker...`);
        this.clearWatchdog(worker);
        if (!proc.killed) {
          proc.kill('SIGTERM');
          setTimeout(() => {
            if (!proc.killed) proc.kill('SIGKILL');
          }, 2500);
        }
      }
    }, 10_000);

    store.updateStream(worker.streamId, {
      pid: proc.pid ?? null,
    });
    this.emitStreamUpdate(worker.streamId);

    proc.stderr?.on('data', (chunk: Buffer) => {
      this.handleStderrChunk(worker, chunk.toString('utf8'));
    });

    proc.on('error', (err) => {
      const msg = `FFmpeg process spawn error: ${err.message}`;
      worker.lastErrorLine = msg;
      this.appendLog(worker.streamId, 'error', msg);
    });

    proc.on('close', (code, signal) => {
      this.clearWatchdog(worker);
      this.handleProcessExit(worker, code, signal, rtmpBaseUrl, video, videoPath);
    });
  }

  private handleStderrChunk(worker: ActiveWorker, text: string): void {
    worker.stderrBuffer += text;
    const lines = worker.stderrBuffer.split(/[\r\n]+/);
    worker.stderrBuffer = lines.pop() ?? '';

    for (const rawLine of lines) {
      const sanitized = sanitizeLogText(rawLine.trim(), [worker.secretKey]);
      if (!sanitized) continue;

      const telemetry = parseFfmpegProgress(sanitized);
      if (telemetry) {
        worker.lastActivityAtMs = Date.now();
        store.setTelemetry(worker.streamId, telemetry);
        this.emit('stream:telemetry', { streamId: worker.streamId, telemetry });

        const currentStream = store.getStreamById(worker.streamId);
        if (
          currentStream &&
          currentStream.status !== 'LIVE' &&
          !worker.stopping &&
          (telemetry.frame > 0 || telemetry.encodedTimeSec >= 0.3)
        ) {
          worker.hasBeenLive = true;
          worker.reconnectAttempt = 0;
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
            `RTMP stream confirmed LIVE (${telemetry.bitrateKbps} kbps @ ${telemetry.fps} fps).`,
          );
          this.emitStreamUpdate(worker.streamId);
          this.emitHistoryUpdate();
        }
        continue;
      }

      const lower = sanitized.toLowerCase();
      if (lower.includes('successfully connected to')) {
        worker.tcpConnected = true;
        worker.lastActivityAtMs = Date.now();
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
        lower.includes('tls') ||
        lower.includes('gnutls') ||
        lower.includes('handshake') ||
        lower.includes('unable to') ||
        lower.includes('could not') ||
        lower.includes('no such file') ||
        lower.includes('netstream')
      ) {
        worker.lastErrorLine = sanitized;
        this.appendLog(worker.streamId, 'error', sanitized);
      } else if (
        lower.includes('warning') ||
        lower.includes('deprecated')
      ) {
        if (!lower.includes('non-monotonous')) {
          this.appendLog(worker.streamId, 'warn', sanitized);
        }
      } else if (
        lower.startsWith('output #0') ||
        lower.startsWith('stream mapping') ||
        lower.startsWith('stream #0:') ||
        lower.includes('starting connection attempt')
      ) {
        worker.lastActivityAtMs = Date.now();
        this.appendLog(worker.streamId, 'info', sanitized);
      }
    }
  }

  private handleProcessExit(
    worker: ActiveWorker,
    code: number | null,
    signal: NodeJS.Signals | null,
    rtmpBaseUrl: string,
    video: VideoAsset,
    videoPath: string,
  ): void {
    worker.process = null;
    store.setTelemetry(worker.streamId, null);

    if (this.isShuttingDown) {
      return;
    }

    const stream = store.getStreamById(worker.streamId);
    if (!stream) {
      this.workers.delete(worker.streamId);
      return;
    }

    const now = new Date().toISOString();
    const durationSec = stream.startedAt
      ? Math.max(0, Math.round((Date.parse(now) - Date.parse(stream.startedAt)) / 1000))
      : 0;

    if (worker.stopping) {
      this.workers.delete(worker.streamId);
      store.updateStream(worker.streamId, {
        status: 'OFFLINE',
        desiredState: 'stopped',
        pid: null,
      });
      store.updateHistorySession(worker.sessionId, {
        endedAt: now,
        durationSec,
        reconnects: stream.reconnectCount,
        finalStatus: 'STOPPED',
        stopReason: 'Stopped by operator',
      });
      this.appendLog(worker.streamId, 'info', 'Broadcast stopped cleanly.');
      this.emitStreamUpdate(worker.streamId);
      this.emitHistoryUpdate();
      return;
    }

    if (!stream.loop && code === 0 && worker.hasBeenLive) {
      this.workers.delete(worker.streamId);
      store.updateStream(worker.streamId, {
        status: 'OFFLINE',
        desiredState: 'stopped',
        pid: null,
      });
      store.updateHistorySession(worker.sessionId, {
        endedAt: now,
        durationSec,
        reconnects: stream.reconnectCount,
        finalStatus: 'COMPLETED',
        stopReason: 'Single-play video finished',
      });
      this.appendLog(worker.streamId, 'info', 'Video playback completed and stream ended.');
      this.emitStreamUpdate(worker.streamId);
      this.emitHistoryUpdate();
      return;
    }

    const rawError =
      worker.lastErrorLine ||
      `FFmpeg exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`;
    const friendlyError = formatFriendlyError(rawError, worker.tcpConnected, rtmpBaseUrl);

    const settings = store.getSettings();
    const immediateReject =
      !worker.hasBeenLive && isUnrecoverableAuthOrConfigError(rawError, worker.tcpConnected);
    const maxAttempts = worker.hasBeenLive ? settings.maxReconnectAttempts : MAX_PRE_LIVE_RETRIES;
    const canRetry =
      stream.autoReconnect &&
      !immediateReject &&
      (maxAttempts === 0 || worker.reconnectAttempt < maxAttempts);

    if (canRetry) {
      worker.reconnectAttempt += 1;
      const effectiveBaseSec = worker.hasBeenLive
        ? Math.max(6, settings.reconnectBaseDelaySec)
        : settings.reconnectBaseDelaySec;
      const delaySec = Math.min(
        30,
        effectiveBaseSec * Math.pow(2, Math.min(worker.reconnectAttempt - 1, 3)),
      );
      const nextReconnectCount = stream.reconnectCount + 1;

      store.updateStream(worker.streamId, {
        status: 'RECONNECTING',
        pid: null,
        reconnectCount: nextReconnectCount,
        lastError: friendlyError,
      });
      store.updateHistorySession(worker.sessionId, {
        reconnects: nextReconnectCount,
      });

      this.appendLog(
        worker.streamId,
        'warn',
        `Connection interrupted (${friendlyError}). Reconnecting in ${delaySec}s (attempt #${worker.reconnectAttempt})...`,
      );
      this.emitStreamUpdate(worker.streamId);
      this.emitHistoryUpdate();

      worker.reconnectTimer = setTimeout(() => {
        worker.reconnectTimer = null;
        if (!worker.stopping && !this.isShuttingDown) {
          this.spawnFfmpegWorker(worker, rtmpBaseUrl, video, videoPath);
        }
      }, delaySec * 1000);
      return;
    }

    this.workers.delete(worker.streamId);
    store.updateStream(worker.streamId, {
      status: 'ERROR',
      desiredState: 'stopped',
      pid: null,
      lastError: friendlyError,
    });
    store.updateHistorySession(worker.sessionId, {
      endedAt: now,
      durationSec,
      reconnects: stream.reconnectCount,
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
      })!;
      this.emitStreamUpdate(streamId);
      return store.toPublicStream(updated);
    }

    worker.stopping = true;
    this.clearWatchdog(worker);
    if (worker.reconnectTimer) {
      clearTimeout(worker.reconnectTimer);
      worker.reconnectTimer = null;
    }

    const proc = worker.process;
    if (proc && !proc.killed) {
      this.appendLog(streamId, 'info', 'Stopping FFmpeg broadcast process...');
      await new Promise<void>((resolve) => {
        const forceKillTimer = setTimeout(() => {
          if (!proc.killed) {
            proc.kill('SIGKILL');
          }
        }, 3500);

        proc.once('close', () => {
          clearTimeout(forceKillTimer);
          resolve();
        });

        proc.kill('SIGTERM');
      });
    } else {
      const now = new Date().toISOString();
      const durationSec = stream.startedAt
        ? Math.max(0, Math.round((Date.parse(now) - Date.parse(stream.startedAt)) / 1000))
        : 0;
      this.workers.delete(streamId);
      store.setTelemetry(streamId, null);
      store.updateStream(streamId, {
        status: 'OFFLINE',
        desiredState: 'stopped',
        pid: null,
      });
      store.updateHistorySession(worker.sessionId, {
        endedAt: now,
        durationSec,
        reconnects: stream.reconnectCount,
        finalStatus: 'STOPPED',
        stopReason: 'Stopped by operator',
      });
      this.appendLog(streamId, 'info', 'Reconnection cancelled and broadcast stopped.');
      this.emitStreamUpdate(streamId);
      this.emitHistoryUpdate();
    }

    const updated = store.getStreamById(streamId)!;
    return store.toPublicStream(updated);
  }

  public async restartStream(streamId: string): Promise<StreamConfigPublic> {
    if (this.workers.has(streamId)) {
      await this.stopStream(streamId);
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
      this.clearWatchdog(worker);
      if (worker.reconnectTimer) {
        clearTimeout(worker.reconnectTimer);
        worker.reconnectTimer = null;
      }
      if (worker.process && !worker.process.killed) {
        worker.process.kill('SIGTERM');
      }
    }
  }
}

export const streamManager = new StreamManager();
