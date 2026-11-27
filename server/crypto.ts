import crypto from 'node:crypto';
import fs from 'node:fs';
import { MASTER_KEY_FILE, ensureDirectories } from './config.ts';

const ALGORITHM = 'aes-256-gcm';
let cachedKey: Buffer | null = null;
let cachedMode: 'env-secret' | 'local-master-key' = 'local-master-key';

function getEncryptionKey(): { key: Buffer; mode: 'env-secret' | 'local-master-key' } {
  if (cachedKey) {
    return { key: cachedKey, mode: cachedMode };
  }

  const envSecret = process.env.STREAM_KEY_SECRET?.trim();
  if (envSecret && envSecret.length >= 16) {
    cachedKey = crypto.createHash('sha256').update(envSecret, 'utf8').digest();
    cachedMode = 'env-secret';
    return { key: cachedKey, mode: cachedMode };
  }

  ensureDirectories();
  if (fs.existsSync(MASTER_KEY_FILE)) {
    const hex = fs.readFileSync(MASTER_KEY_FILE, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(hex)) {
      cachedKey = Buffer.from(hex, 'hex');
      cachedMode = 'local-master-key';
      return { key: cachedKey, mode: cachedMode };
    }
  }

  const generated = crypto.randomBytes(32);
  fs.writeFileSync(MASTER_KEY_FILE, generated.toString('hex'), {
    encoding: 'utf8',
    mode: 0o600,
  });
  cachedKey = generated;
  cachedMode = 'local-master-key';
  return { key: cachedKey, mode: cachedMode };
}

export function getEncryptionMode(): 'env-secret' | 'local-master-key' {
  return getEncryptionKey().mode;
}

export function encryptSecret(plaintext: string): string {
  const { key } = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${authTag.toString('base64')}.${encrypted.toString('base64')}`;
}

export function decryptSecret(payload: string): string {
  const parts = payload.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted credential format.');
  }
  const [ivB64, tagB64, dataB64] = parts;
  const { key } = getEncryptionKey();
  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const encrypted = Buffer.from(dataB64, 'base64');

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}

export function maskStreamKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 4) return '••••';
  return `••••••••••••${trimmed.slice(-4)}`;
}

export function computeDestinationFingerprint(rtmpUrl: string, streamKey: string): string {
  const normalizedUrl = rtmpUrl.trim().replace(/\/+$/, '').toLowerCase();
  return crypto
    .createHash('sha256')
    .update(`${normalizedUrl}::${streamKey.trim()}`, 'utf8')
    .digest('hex');
}

export function sanitizeLogText(raw: string, secrets: string[]): string {
  let sanitized = raw;

  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      sanitized = sanitized.split(secret).join('***MASKED_KEY***');
    }
  }

  // Also strip any rtmp(s)://host/app/<key> trailing stream key segment while keeping base ingest URLs intact
  sanitized = sanitized.replace(
    /(rtmps?:\/\/[^/\s'"]+\/[^/\s'"]+\/)([^\s/'"]+)/gi,
    (_match, prefix) => `${prefix}***MASKED_KEY***`,
  );

  return sanitized;
}
