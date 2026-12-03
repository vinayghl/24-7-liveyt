import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ROOT_DIR = process.cwd();
export const DATA_DIR = path.resolve(ROOT_DIR, 'data');
export const STORAGE_DIR = path.resolve(ROOT_DIR, 'storage');
export const VIDEOS_DIR = path.resolve(STORAGE_DIR, 'videos');
export const THUMBNAILS_DIR = path.resolve(STORAGE_DIR, 'thumbnails');
export const STORE_FILE = path.resolve(DATA_DIR, 'store.json');
export const MASTER_KEY_FILE = path.resolve(DATA_DIR, '.master.key');

const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const parseCliPort = (): number | null => {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--port' && args[i + 1]) {
      const p = Number.parseInt(args[i + 1], 10);
      if (Number.isFinite(p) && p > 0) return p;
    } else if (arg.startsWith('--port=')) {
      const p = Number.parseInt(arg.slice('--port='.length), 10);
      if (Number.isFinite(p) && p > 0) return p;
    }
  }
  return null;
};

/**
 * Returns the real vCPU budget available to this container.
 * Docker / Cloud Run / Render / Fly containers often report the host VM's
 * core count via `os.cpus().length` even when cgroup quotas cap CPU to 0.5–2 vCPUs.
 */
export function getEffectiveCpuCount(): number {
  const osCount = Math.max(1, os.cpus().length || 2);
  let cgroupLimit: number | null = null;

  try {
    // cgroup v2: "/sys/fs/cgroup/cpu.max" -> "<quota> <period>" or "max <period>"
    const cpuMaxPath = '/sys/fs/cgroup/cpu.max';
    if (fs.existsSync(cpuMaxPath)) {
      const raw = fs.readFileSync(cpuMaxPath, 'utf8').trim();
      const [quotaStr, periodStr] = raw.split(/\s+/);
      if (quotaStr && quotaStr !== 'max') {
        const quota = Number.parseFloat(quotaStr);
        const period = Number.parseFloat(periodStr || '100000');
        if (Number.isFinite(quota) && quota > 0 && Number.isFinite(period) && period > 0) {
          cgroupLimit = quota / period;
        }
      }
    }
  } catch {
    // ignore cgroup v2 read errors
  }

  if (cgroupLimit === null) {
    try {
      // cgroup v1: cpu.cfs_quota_us / cpu.cfs_period_us
      const quotaPath = '/sys/fs/cgroup/cpu/cpu.cfs_quota_us';
      const periodPath = '/sys/fs/cgroup/cpu/cpu.cfs_period_us';
      if (fs.existsSync(quotaPath) && fs.existsSync(periodPath)) {
        const quota = Number.parseFloat(fs.readFileSync(quotaPath, 'utf8').trim());
        const period = Number.parseFloat(fs.readFileSync(periodPath, 'utf8').trim());
        if (Number.isFinite(quota) && quota > 0 && Number.isFinite(period) && period > 0) {
          cgroupLimit = quota / period;
        }
      }
    } catch {
      // ignore cgroup v1 read errors
    }
  }

  if (cgroupLimit !== null && Number.isFinite(cgroupLimit) && cgroupLimit > 0) {
    return Math.max(0.25, Math.min(osCount, Math.round(cgroupLimit * 100) / 100));
  }
  return osCount;
}

const kServiceName = (process.env.K_SERVICE || '').trim();
export const IS_EPHEMERAL_SANDBOX =
  /^ais-(dev|pre)-/i.test(kServiceName) || process.env.EPHEMERAL_SANDBOX === 'true';
export const HOSTING_ENVIRONMENT = /^ais-pre-/i.test(kServiceName)
  ? 'AI Studio Shared Preview (Ephemeral Sandbox)'
  : /^ais-dev-/i.test(kServiceName)
    ? 'AI Studio Dev Preview (Ephemeral Sandbox)'
    : kServiceName
      ? `Cloud Run (${kServiceName})`
      : process.env.FLY_APP_NAME
        ? `Fly.io (${process.env.FLY_APP_NAME})`
        : process.env.RENDER_SERVICE_NAME
          ? `Render (${process.env.RENDER_SERVICE_NAME})`
          : 'Dedicated Node.js Server';

export const PORT = parseCliPort() ?? parsePositiveInt(process.env.PORT, 3000);
export const MAX_UPLOAD_MB = parsePositiveInt(process.env.MAX_UPLOAD_MB, 4096);
export const MAX_STORAGE_MB = parsePositiveInt(process.env.MAX_STORAGE_MB, 25600);
export const MAX_THUMBNAIL_BYTES = 10 * 1024 * 1024;
export const UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB chunks (responsive progress & mobile/proxy safe)

export const ALLOWED_VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.mkv']);
export const ALLOWED_VIDEO_MIMES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/x-matroska',
  'video/matroska',
  'application/octet-stream',
]);

export const ALLOWED_IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
export const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export const DEFAULT_YOUTUBE_RTMP_URL = 'rtmps://a.rtmps.youtube.com/live2';

export function ensureDirectories(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(VIDEOS_DIR, { recursive: true });
  fs.mkdirSync(THUMBNAILS_DIR, { recursive: true });
}
