import { useEffect, useState } from 'react';

export function useThumbnailSize(key: string, initial: number, min: number, max: number) {
  const [size, setSize] = useState(initial);
  useEffect(() => {
    try {
      const value = localStorage.getItem(key);
      if (!value || !Number.isFinite(Number(value))) return;
      queueMicrotask(() => setSize(Math.max(min, Math.min(max, Number(value)))));
    } catch {
      // Keep the default when the browser blocks local storage.
    }
  }, [key, min, max]);

  function changeSize(next: number) {
    setSize(next);
    try {
      localStorage.setItem(key, String(next));
    } catch {
      // The slider still works for this visit.
    }
  }
  return [size, changeSize] as const;
}
