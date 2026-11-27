import { AlertTriangle, Loader2, Radio, RefreshCw, Square } from 'lucide-react';
import type { StreamStatus } from '../types/streaming';

interface StatusIndicatorProps {
  status: StreamStatus;
  size?: 'sm' | 'md';
}

export function StatusIndicator({ status, size = 'md' }: StatusIndicatorProps) {
  const padding = size === 'sm' ? 'px-2 py-0.5 text-xs' : 'px-2.5 py-1 text-xs';

  switch (status) {
    case 'LIVE':
      return (
        <span
          className={`inline-flex items-center gap-1.5 rounded-md border border-rose-500/30 bg-rose-500/15 font-mono font-semibold tracking-wide text-rose-300 whitespace-nowrap shrink-0 ${padding}`}
        >
          <Radio className="h-3.5 w-3.5 text-rose-400" />
          LIVE
        </span>
      );
    case 'CONNECTING':
      return (
        <span
          className={`inline-flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/15 font-mono font-semibold tracking-wide text-amber-300 whitespace-nowrap shrink-0 ${padding}`}
        >
          <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-400" />
          CONNECTING
        </span>
      );
    case 'RECONNECTING':
      return (
        <span
          className={`inline-flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/15 font-mono font-semibold tracking-wide text-amber-300 whitespace-nowrap shrink-0 ${padding}`}
        >
          <RefreshCw className="h-3.5 w-3.5 animate-spin text-amber-400" />
          RECONNECTING
        </span>
      );
    case 'ERROR':
      return (
        <span
          className={`inline-flex items-center gap-1.5 rounded-md border border-red-500/30 bg-red-500/15 font-mono font-semibold tracking-wide text-red-300 whitespace-nowrap shrink-0 ${padding}`}
        >
          <AlertTriangle className="h-3.5 w-3.5 text-red-400" />
          ERROR
        </span>
      );
    case 'OFFLINE':
    default:
      return (
        <span
          className={`inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-white/[0.04] font-mono font-medium tracking-wide text-zinc-400 whitespace-nowrap shrink-0 ${padding}`}
        >
          <Square className="h-3 w-3 text-zinc-500" />
          OFFLINE
        </span>
      );
  }
}
