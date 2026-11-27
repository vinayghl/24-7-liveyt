const STORAGE_KEY = 'loopcast_backend_url';

function normalizeBackendUrl(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, ''));
  } catch {
    return '';
  }
}

export function getBackendBaseUrl(): string {
  if (typeof window !== 'undefined') {
    try {
      const saved = normalizeBackendUrl(window.localStorage.getItem(STORAGE_KEY));
      if (saved) return saved;
    } catch {
      // ignore localStorage access issues
    }
  }
  const envUrl = normalizeBackendUrl(import.meta.env.VITE_BACKEND_URL as string | undefined);
  return envUrl;
}

export function setBackendBaseUrl(rawUrl: string | null): string {
  const normalized = normalizeBackendUrl(rawUrl);
  if (typeof window !== 'undefined') {
    try {
      if (normalized) {
        window.localStorage.setItem(STORAGE_KEY, normalized);
      } else {
        window.localStorage.removeItem(STORAGE_KEY);
      }
    } catch {
      // ignore localStorage access issues
    }
  }
  return normalized;
}

export function apiUrl(path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const base = getBackendBaseUrl();
  return base ? `${base}${normalizedPath}` : normalizedPath;
}

export function wsUrl(): string {
  const base = getBackendBaseUrl();
  if (base) {
    const parsed = new URL(base);
    const protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    const prefix = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    return `${protocol}//${parsed.host}${prefix}/ws`;
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}
