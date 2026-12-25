import { useEffect, useState } from 'react';
import { safeHostname } from './format';

const FAVICON_PALETTE = [
  '#3b6fe0',
  '#2f9e6b',
  '#b8642a',
  '#c2364a',
  '#7c5cd6',
  '#0f8b8d',
  '#b08b2e',
  '#4f6bd8',
];

function hashSeed(seed: string): number {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) | 0;
  }
  return Math.abs(hash);
}

export function faviconColorFor(seed: string): string {
  return FAVICON_PALETTE[hashSeed(seed) % FAVICON_PALETTE.length];
}

export interface FaviconProps {
  faviconUrl?: string;
  title: string;
  url?: string;
  size?: number;
  className?: string;
}

export function Favicon({ faviconUrl, title, url = '', size = 16, className = '' }: FaviconProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [faviconUrl]);

  if (faviconUrl && !failed) {
    return (
      <img
        className={`favicon ${className}`.trim()}
        src={faviconUrl}
        width={size}
        height={size}
        alt=""
        draggable={false}
        onError={() => setFailed(true)}
      />
    );
  }

  const host = safeHostname(url);
  const seed = host || title || '?';
  const letter = (title.trim().charAt(0) || host.charAt(0) || '?').toUpperCase();

  return (
    <span
      className={`favicon favicon--fallback ${className}`.trim()}
      style={{
        width: size,
        height: size,
        background: faviconColorFor(seed),
        fontSize: Math.max(8, Math.round(size * 0.62)),
      }}
      aria-hidden="true"
    >
      {letter}
    </span>
  );
}
