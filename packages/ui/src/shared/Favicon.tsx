import { useEffect, useState } from 'react';
import { GlobeIcon } from './icons';

export interface FaviconProps {
  faviconUrl?: string;
  title: string;
  url?: string;
  size?: number;
  className?: string;
}

export function Favicon({ faviconUrl, size = 16, className = '' }: FaviconProps) {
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

  return (
    <span
      className={`favicon favicon--fallback ${className}`.trim()}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <GlobeIcon size={size} />
    </span>
  );
}
