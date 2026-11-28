import { useCallback, useEffect, useState } from 'react';

function readStoredValue<T>(
  key: string,
  fallback: T,
  validate?: (value: unknown) => value is T,
): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (validate && !validate(parsed)) return fallback;
    return parsed as T;
  } catch {
    return fallback;
  }
}

export function useLocalStorageState<T>(
  key: string,
  initialValue: T,
  validate?: (value: unknown) => value is T,
): [T, (next: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => readStoredValue(key, initialValue, validate));

  const setPersistedValue = useCallback(
    (next: T | ((prev: T) => T)) => {
      setValue((prev) => {
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        try {
          if (typeof window !== 'undefined') {
            window.localStorage.setItem(key, JSON.stringify(resolved));
          }
        } catch {
          // ignore storage quota / privacy mode errors
        }
        return resolved;
      });
    },
    [key],
  );

  useEffect(() => {
    const handleStorage = (ev: StorageEvent) => {
      if (ev.key !== key) return;
      if (ev.newValue === null) {
        setValue(initialValue);
        return;
      }
      try {
        const parsed: unknown = JSON.parse(ev.newValue);
        if (!validate || validate(parsed)) {
          setValue(parsed as T);
        }
      } catch {
        // ignore malformed cross-tab value
      }
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, [key, initialValue, validate]);

  return [value, setPersistedValue];
}
