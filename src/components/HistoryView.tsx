import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, Radio, Search, Square } from 'lucide-react';
import type { StreamSessionRecord } from '../types/streaming';
import { formatDuration, formatTimestamp } from '../utils/format';

interface HistoryViewProps {
  history: StreamSessionRecord[];
}

type HistoryFilter = 'ALL' | 'LIVE' | 'STOPPED' | 'COMPLETED' | 'ERROR';

function SessionStatusBadge({ status }: { status: StreamSessionRecord['finalStatus'] }) {
  switch (status) {
    case 'LIVE':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-mono font-semibold text-rose-400">
          <Radio className="h-3.5 w-3.5" />
          LIVE
        </span>
      );
    case 'CONNECTING':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-mono font-semibold text-amber-400">
          <Clock className="h-3.5 w-3.5" />
          CONNECTING
        </span>
      );
    case 'COMPLETED':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-mono font-medium text-emerald-400">
          <CheckCircle2 className="h-3.5 w-3.5" />
          COMPLETED
        </span>
      );
    case 'ERROR':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-mono font-medium text-red-400">
          <AlertTriangle className="h-3.5 w-3.5" />
          ERROR
        </span>
      );
    case 'STOPPED':
    default:
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-mono font-medium text-zinc-400">
          <Square className="h-3 w-3" />
          STOPPED
        </span>
      );
  }
}

export function HistoryView({ history }: HistoryViewProps) {
  const [filter, setFilter] = useState<HistoryFilter>('ALL');
  const [search, setSearch] = useState('');

  const filtered = history.filter((item) => {
    if (filter !== 'ALL' && item.finalStatus !== filter) return false;
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      return (
        item.streamTitle.toLowerCase().includes(q) ||
        item.videoName.toLowerCase().includes(q) ||
        item.stopReason.toLowerCase().includes(q)
      );
    }
    return true;
  });

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display text-xl font-semibold text-zinc-100">Streaming History</h2>
        <p className="text-sm text-zinc-400">
          Audit log of broadcast sessions, durations, automatic reconnections, and stop reasons.
        </p>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 rounded-lg border border-white/[0.08] bg-[#111318] p-1">
          {(['ALL', 'LIVE', 'STOPPED', 'COMPLETED', 'ERROR'] as HistoryFilter[]).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setFilter(tab)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                filter === tab
                  ? 'bg-white/[0.1] text-zinc-100'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              {tab === 'ALL' ? 'All Sessions' : tab.charAt(0) + tab.slice(1).toLowerCase()}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by channel or video..."
            className="w-full rounded-lg border border-white/[0.08] bg-[#111318] py-1.5 pl-8 pr-3 text-xs text-zinc-100 placeholder-zinc-500 focus:border-rose-500/60 focus:outline-none"
          />
        </div>
      </div>

      {/* History Table */}
      <div className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#111318]">
        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 px-4 text-center">
            <Clock className="h-8 w-8 text-zinc-600" />
            <p className="text-sm font-medium text-zinc-300">No broadcast sessions recorded yet</p>
            <p className="text-xs text-zinc-500">
              Sessions appear here automatically whenever a 24/7 broadcast starts or stops.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-white/[0.08] bg-white/[0.02] text-xs font-medium text-zinc-400">
                <tr>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Channel & Video</th>
                  <th className="px-4 py-3">Started</th>
                  <th className="px-4 py-3">Ended</th>
                  <th className="px-4 py-3 text-right">Duration</th>
                  <th className="px-4 py-3 text-right">Reconnects</th>
                  <th className="px-4 py-3">Notes / Stop Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06]">
                {filtered.map((item) => (
                  <tr key={item.id} className="hover:bg-white/[0.02] transition-colors">
                    <td className="px-4 py-3 whitespace-nowrap">
                      <SessionStatusBadge status={item.finalStatus} />
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-medium text-zinc-100">{item.streamTitle}</div>
                      <div className="max-w-[240px] truncate text-xs text-zinc-500">
                        {item.videoName} · {item.quality.toUpperCase()} · {item.loop ? 'Loop' : 'Once'}
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-zinc-300 whitespace-nowrap">
                      {formatTimestamp(item.startedAt)}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-zinc-400 whitespace-nowrap">
                      {item.endedAt ? formatTimestamp(item.endedAt) : 'Active'}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-xs text-zinc-200 tabular-nums whitespace-nowrap">
                      {item.endedAt ? formatDuration(item.durationSec) : 'Running'}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-xs text-zinc-300 tabular-nums">
                      {item.reconnects}
                    </td>
                    <td className="px-4 py-3 max-w-[260px] truncate text-xs text-zinc-400" title={item.stopReason}>
                      {item.stopReason}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
