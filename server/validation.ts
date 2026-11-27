import net from 'node:net';
import path from 'node:path';
import { VIDEOS_DIR } from './config.ts';
import type { VideoQualityPreset } from '../src/types/streaming.ts';

function isPrivateOrLoopbackIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 10) return true; // 10.0.0.0/8 private
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    return false;
  }
  if (net.isIPv6(ip)) {
    const normalized = ip.toLowerCase();
    if (normalized === '::1' || normalized === '::') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
    if (normalized.startsWith('fe80:')) return true;
    return false;
  }
  return false;
}

export function validateRtmpUrl(rawUrl: string): { valid: boolean; normalized?: string; error?: string } {
  if (typeof rawUrl !== 'string') {
    return { valid: false, error: 'RTMP Server URL must be a string.' };
  }
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return { valid: false, error: 'RTMP Server URL is required.' };
  }
  if (/[\s\r\n\0]/.test(trimmed)) {
    return { valid: false, error: 'RTMP Server URL cannot contain whitespace or control characters.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Invalid RTMP Server URL format. Expected rtmp://a.rtmp.youtube.com/live2' };
  }

  if (parsed.protocol !== 'rtmp:' && parsed.protocol !== 'rtmps:') {
    return { valid: false, error: 'RTMP Server URL must use rtmp:// or rtmps:// protocol.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (!host) {
    return { valid: false, error: 'RTMP Server URL must include a valid hostname.' };
  }

  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return { valid: false, error: 'Localhost and internal hostnames are not permitted for RTMP output.' };
  }

  if (net.isIP(host) && isPrivateOrLoopbackIp(host)) {
    return { valid: false, error: 'Private or loopback IP addresses are not permitted for RTMP output.' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Do not embed credentials in the RTMP Server URL.' };
  }

  return { valid: true, normalized: trimmed };
}

export function validateStreamKey(rawKey: string): { valid: boolean; trimmed?: string; error?: string } {
  if (typeof rawKey !== 'string') {
    return { valid: false, error: 'YouTube Stream Key must be a string.' };
  }
  const trimmed = rawKey.trim();
  if (!trimmed) {
    return { valid: false, error: 'YouTube Stream Key is required.' };
  }
  if (/[\s\r\n\0\/\\]/.test(trimmed)) {
    return { valid: false, error: 'YouTube Stream Key contains invalid whitespace or slash characters.' };
  }
  if (trimmed.length < 4 || trimmed.length > 200) {
    return { valid: false, error: 'YouTube Stream Key length must be between 4 and 200 characters.' };
  }
  return { valid: true, trimmed };
}

export function validateQualityPreset(raw: unknown): VideoQualityPreset {
  if (raw === 'copy' || raw === '1080p' || raw === '720p' || raw === '480p') {
    return raw;
  }
  return '720p';
}

export function resolveSafeVideoPath(storedFilename: string): string {
  if (!storedFilename || path.basename(storedFilename) !== storedFilename) {
    throw new Error('Invalid video filename.');
  }
  const resolved = path.resolve(VIDEOS_DIR, storedFilename);
  if (!resolved.startsWith(VIDEOS_DIR + path.sep)) {
    throw new Error('Path traversal rejected.');
  }
  return resolved;
}
