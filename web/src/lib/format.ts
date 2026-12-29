const UNITS: Array<[size: number, suffix: string, digits: number]> = [
  [1e3, 'K', 1],
  [1e6, 'M', 1],
  [1e9, 'B', 2],
];

/** 1_250_000_000 -> "1.25B", 450_200_000 -> "450.2M", 12_400 -> "12.4K" */
export function formatCompact(n: number): string {
  if (n < 1000) return formatInt(n);
  for (const [size, suffix, digits] of UNITS) {
    // Compare after rounding so 999,960 becomes 1M, not 1000K.
    const scaled = Number((n / size).toFixed(digits));
    if (scaled < 1000) return `${scaled}${suffix}`;
  }
  return `${Number((n / 1e12).toFixed(2))}T`;
}

export function formatInt(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/** Keeps tiny progress readable: 0.00124% instead of 0%. */
export function formatPercent(pct: number): string {
  if (pct === 0) return '0%';
  if (pct >= 99.995 || Number.isInteger(pct)) return `${Number(pct.toFixed(2))}%`;
  if (pct >= 1) return `${pct.toFixed(2)}%`;
  return `${Number(pct.toPrecision(3))}%`;
}

export function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '–';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${Number((ms / 1000).toFixed(ms < 10_000 ? 2 : 1))} s`;
  return formatDuration(ms / 1000);
}

export function formatDuration(sec: number): string {
  if (sec < 60) return `${Math.floor(sec)}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours}h ${min % 60}m`;
  return `${formatInt(Math.floor(hours / 24))}d ${hours % 24}h`;
}

export function formatAgo(iso: string | null): string {
  if (!iso) return 'never';
  const sec = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (sec < 5) return 'just now';
  return `${formatDuration(sec)} ago`;
}

/** "resets in 2h 14m", or a local date once it is more than a day out. */
export function formatReset(iso: string, now = Date.now()): string {
  const at = Date.parse(iso);
  const sec = (at - now) / 1000;
  if (Number.isNaN(at)) return 'reset time unknown';
  if (sec <= 0) return 'reset due';
  if (sec < 86_400) return `resets in ${formatDuration(sec)}`;
  const when = new Date(at).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return `resets ${when}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Number((bytes / 1024).toFixed(1))} KB`;
  return `${Number((bytes / 1024 / 1024).toFixed(2))} MB`;
}

/** Hides the password in proxy URLs like socks5h://user:pass@host:1080 */
export function maskProxyUrl(url: string): string {
  return url.replace(/(\/\/[^/@]*?:)[^/]*@/, '$1••••@');
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${formatInt(n)} ${n === 1 ? one : many}`;
}
