import { useEffect, useState } from 'react';
import { Film } from 'lucide-react';

interface ThumbnailFrameProps {
  src: string | null;
  alt: string;
  className?: string;
  iconClassName?: string;
}

export function ThumbnailFrame({
  src,
  alt,
  className = '',
  iconClassName = 'h-5 w-5 text-zinc-600',
}: ThumbnailFrameProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (!src || failed) {
    return (
      <div
        className={`flex items-center justify-center bg-gradient-to-br from-[#161922] to-[#0B0C10] border border-white/[0.08] ${className}`}
      >
        <Film className={iconClassName} />
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={`object-cover bg-[#0B0C10] border border-white/[0.08] ${className}`}
    />
  );
}
