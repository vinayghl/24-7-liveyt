import { spawn } from 'node:child_process';

export interface ProbeMetadata {
  durationSec: number;
  videoDurationSec: number;
  audioDurationSec: number | null;
  width: number;
  height: number;
  fps: number;
  isVfr: boolean;
  keyframeIntervalSec: number | null;
  hasDisplayRotation: boolean;
  videoCodec: string;
  audioCodec: string | null;
  hasAudio: boolean;
  bitrateKbps: number;
}

function parseFrameRate(raw: string | undefined): number {
  if (!raw) return 30;
  const parts = raw.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      const val = num / den;
      if (val > 0 && val <= 240) return Math.round(val * 100) / 100;
    }
  }
  const direct = Number(raw);
  return Number.isFinite(direct) && direct > 0 && direct <= 240 ? Math.round(direct * 100) / 100 : 30;
}

function parsePositiveSeconds(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 1000) / 1000 : null;
}

function probeKeyframeIntervalSec(filePath: string, videoDurationSec: number): Promise<number | null> {
  return new Promise((resolve) => {
    const args = [
      '-v',
      'quiet',
      '-select_streams',
      'v:0',
      '-skip_frame',
      'nokey',
      '-show_entries',
      'frame=best_effort_timestamp_time',
      '-read_intervals',
      '%+16',
      '-of',
      'csv=p=0',
      filePath,
    ];

    const proc = spawn('ffprobe', args, { shell: false });
    let stdout = '';
    let settled = false;

    const finish = (val: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(null);
    }, 3500);

    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    proc.on('error', () => finish(null));
    proc.on('close', (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      const timestamps = stdout
        .split(/[\r\n]+/)
        .map((line) => Number.parseFloat(line.trim()))
        .filter((val) => Number.isFinite(val) && val >= 0)
        .slice(0, 8);

      if (timestamps.length >= 2) {
        let maxGap = 0;
        for (let i = 1; i < timestamps.length; i++) {
          const gap = timestamps[i] - timestamps[i - 1];
          if (gap > maxGap) maxGap = gap;
        }
        finish(maxGap > 0 ? Math.round(maxGap * 100) / 100 : null);
        return;
      }

      if (timestamps.length === 1 && videoDurationSec > 0) {
        finish(Math.round(videoDurationSec * 100) / 100);
        return;
      }

      finish(null);
    });
  });
}

export function checkBinaryVersion(binary: 'ffmpeg' | 'ffprobe'): Promise<{ available: boolean; version: string }> {
  return new Promise((resolve) => {
    const proc = spawn(binary, ['-version'], { shell: false });
    let stdout = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    proc.on('error', () => {
      resolve({ available: false, version: 'Not installed' });
    });
    proc.on('close', (code) => {
      if (code !== 0) {
        resolve({ available: false, version: 'Unavailable' });
        return;
      }
      const firstLine = stdout.split(/\r?\n/)[0]?.trim() ?? '';
      const match = firstLine.match(/version\s+([^\s]+)/i);
      resolve({
        available: true,
        version: match ? match[1] : firstLine || 'Installed',
      });
    });
  });
}

export function probeVideoFile(filePath: string): Promise<ProbeMetadata> {
  return new Promise((resolve, reject) => {
    const args = [
      '-v',
      'quiet',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      filePath,
    ];

    const proc = spawn('ffprobe', args, { shell: false });
    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to invoke ffprobe: ${err.message}`));
    });

    proc.on('close', async (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || 'Uploaded file is not a valid video container.'));
        return;
      }

      try {
        const parsed = JSON.parse(stdout) as {
          streams?: Array<{
            codec_type?: string;
            codec_name?: string;
            width?: number;
            height?: number;
            duration?: string;
            avg_frame_rate?: string;
            r_frame_rate?: string;
            tags?: { rotate?: string };
            side_data_list?: Array<{ rotation?: number | string; side_data_type?: string }>;
          }>;
          format?: {
            duration?: string;
            bit_rate?: string;
          };
        };

        const streams = parsed.streams ?? [];
        const videoStream = streams.find((s) => s.codec_type === 'video');
        if (!videoStream) {
          reject(new Error('No valid video track found inside uploaded file.'));
          return;
        }

        const audioStream = streams.find((s) => s.codec_type === 'audio');
        const formatDurationSec = Math.max(0, Number.parseFloat(parsed.format?.duration ?? '0') || 0);
        const videoDurationSec = parsePositiveSeconds(videoStream.duration) ?? formatDurationSec;
        const audioDurationSec = audioStream
          ? parsePositiveSeconds(audioStream.duration) ?? formatDurationSec
          : null;
        const bitRateBps = Number.parseInt(parsed.format?.bit_rate ?? '0', 10) || 0;

        // Parse rotation from display matrix or stream rotate tag so orientation reflects visible portrait/landscape
        let rotationDeg = 0;
        const sideRotation = videoStream.side_data_list?.find(
          (sd) => sd.rotation !== undefined,
        )?.rotation;
        if (sideRotation !== undefined) {
          const parsedRot = Number(sideRotation);
          if (Number.isFinite(parsedRot)) rotationDeg = parsedRot;
        } else if (videoStream.tags?.rotate) {
          const parsedRot = Number.parseFloat(videoStream.tags.rotate);
          if (Number.isFinite(parsedRot)) rotationDeg = parsedRot;
        }
        const normalizedRot = ((Math.round(rotationDeg) % 360) + 360) % 360;
        const isQuarterTurnRotated = normalizedRot === 90 || normalizedRot === 270;
        const hasDisplayRotation = normalizedRot !== 0;

        const rawWidth = videoStream.width ?? 0;
        const rawHeight = videoStream.height ?? 0;
        const displayWidth = isQuarterTurnRotated ? rawHeight : rawWidth;
        const displayHeight = isQuarterTurnRotated ? rawWidth : rawHeight;

        const avgFps = videoStream.avg_frame_rate ? parseFrameRate(videoStream.avg_frame_rate) : 0;
        const rFps = videoStream.r_frame_rate ? parseFrameRate(videoStream.r_frame_rate) : 0;
        const fps = avgFps > 0 ? avgFps : rFps > 0 ? rFps : 30;
        const isVfr = avgFps > 0 && rFps > 0 && Math.abs(avgFps - rFps) > 1.0;

        const keyframeIntervalSec = await probeKeyframeIntervalSec(filePath, videoDurationSec);

        resolve({
          durationSec: Math.round(formatDurationSec * 10) / 10,
          videoDurationSec: Math.round(videoDurationSec * 1000) / 1000,
          audioDurationSec: audioDurationSec !== null ? Math.round(audioDurationSec * 1000) / 1000 : null,
          width: displayWidth,
          height: displayHeight,
          fps,
          isVfr,
          keyframeIntervalSec,
          hasDisplayRotation,
          videoCodec: videoStream.codec_name ?? 'unknown',
          audioCodec: audioStream?.codec_name ?? null,
          hasAudio: Boolean(audioStream),
          bitrateKbps: Math.round(bitRateBps / 1000),
        });
      } catch {
        reject(new Error('Failed to parse video metadata from ffprobe.'));
      }
    });
  });
}

export function generateVideoThumbnail(
  videoPath: string,
  outputPath: string,
  timestampSec = 1,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const safeTs = Math.max(0, Number.isFinite(timestampSec) ? timestampSec : 1);
    const args = [
      '-y',
      '-ss',
      safeTs.toFixed(2),
      '-i',
      videoPath,
      '-frames:v',
      '1',
      '-vf',
      'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=090a0d',
      '-q:v',
      '2',
      outputPath,
    ];

    const proc = spawn('ffmpeg', args, { shell: false });
    let stderr = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    proc.on('error', (err) => {
      reject(new Error(`Failed to invoke ffmpeg for thumbnail: ${err.message}`));
    });
    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || 'FFmpeg thumbnail extraction failed.'));
        return;
      }
      resolve();
    });
  });
}

export async function prepareYoutubeThumbnailBuffer(
  imagePath: string,
): Promise<{ buffer: Buffer; mimeType: 'image/jpeg' | 'image/png' }> {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const maxBytes = 2 * 1024 * 1024;
  const ext = path.extname(imagePath).toLowerCase();
  const stat = fs.statSync(imagePath);

  if ((ext === '.jpg' || ext === '.jpeg' || ext === '.png') && stat.size <= maxBytes) {
    return {
      buffer: fs.readFileSync(imagePath),
      mimeType: ext === '.png' ? 'image/png' : 'image/jpeg',
    };
  }

  // Convert WebP or oversized images to <=2 MB 1280x720 JPEG via FFmpeg
  for (const quality of ['2', '5', '8']) {
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const args = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        imagePath,
        '-frames:v',
        '1',
        '-vf',
        'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=090a0d',
        '-q:v',
        quality,
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        'pipe:1',
      ];
      const proc = spawn('ffmpeg', args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks: Buffer[] = [];
      let stderr = '';
      proc.stdout?.on('data', (c: Buffer) => chunks.push(c));
      proc.stderr?.on('data', (c: Buffer) => {
        stderr += c.toString('utf8');
      });
      proc.on('error', (err) => reject(new Error(`Failed to prepare thumbnail: ${err.message}`)));
      proc.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(stderr.trim() || 'Failed to encode JPEG thumbnail for YouTube.'));
          return;
        }
        resolve(Buffer.concat(chunks));
      });
    });

    if (buffer.length <= maxBytes || quality === '8') {
      return { buffer, mimeType: 'image/jpeg' };
    }
  }

  throw new Error('Thumbnail could not be compressed under YouTube 2 MB limit.');
}
