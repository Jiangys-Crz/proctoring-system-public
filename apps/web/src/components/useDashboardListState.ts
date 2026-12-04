'use client';

import { useEffect, useState } from 'react';

type ListFields = Record<string, string | string[]>;

// Restore after hydration so a direct visit and a server-rendered list agree.
export function useDashboardListState<T extends ListFields>(key: string, defaults: T) {
  const [state, setState] = useState(defaults);
  const [loadedKey, setLoadedKey] = useState('');
  useEffect(() => {
    let initial = defaults;
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
      if (saved && Object.entries(defaults).every(([name, value]) =>
        Array.isArray(value)
          ? Array.isArray(saved[name]) && saved[name].every((item: unknown) => typeof item === 'string')
          : typeof saved[name] === 'string'
      )) initial = saved;
    } catch { /* Storage is optional in restricted browser sessions. */ }
    setState(initial);
    setLoadedKey(key);
  }, [key, defaults]);

  useEffect(() => {
    if (loadedKey !== key) return;
    try { sessionStorage.setItem(key, JSON.stringify(state)); } catch { /* Keep the in-memory filters. */ }
  }, [key, loadedKey, state]);
  return [state, setState] as const;
}
