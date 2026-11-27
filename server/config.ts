import fs from 'node:fs';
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

export const PORT = parsePositiveInt(process.env.PORT, 3000);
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
