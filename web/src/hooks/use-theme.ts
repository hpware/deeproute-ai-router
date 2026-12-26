import { useState } from 'react';

export type Theme = 'dark' | 'light';

/** index.html applies the saved theme before first paint; this keeps it in sync after that. */
export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() =>
    document.documentElement.classList.contains('dark') ? 'dark' : 'light'
  );
  const toggle = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.classList.toggle('dark', next === 'dark');
    try {
      localStorage.setItem('deeproute-theme', next);
    } catch {
      // Private mode: the choice just won't survive a reload.
    }
    setTheme(next);
  };
  return [theme, toggle];
}
