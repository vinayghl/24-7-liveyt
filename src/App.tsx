import { useState } from 'react';
import {
  Activity,
  Film,
  HardDrive,
  History,
  LayoutDashboard,
  Menu,
  Radio,
  Settings,
  Tv,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { DashboardView } from './components/DashboardView';
import { HistoryView } from './components/HistoryView';
import { MyStreamsView } from './components/MyStreamsView';
import { SettingsView } from './components/SettingsView';
import { VideoLibraryView } from './components/VideoLibraryView';
import { useStreamSocket } from './hooks/useStreamSocket';
import { formatBytes } from './utils/format';

type NavTab = 'dashboard' | 'streams' | 'library' | 'history' | 'settings';

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'streams', label: 'My Streams', icon: Tv },
  { id: 'library', label: 'Video Library', icon: Film },
  { id: 'history', label: 'Streaming History', icon: History },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export default function App() {
  const {
    wsState,
    isLoaded,
    streams,
    videos,
    history,
    settings,
    logsByStream,
    system,
    createStream,
    updateStreamConfig,
    deleteStream,
    startStream,
    stopStream,
    restartStream,
    clearLogs,
    deleteVideo,
    updateSettings,
    uploadVideoWithProgress,
    uploadStreamThumbnail,
    deleteStreamThumbnail,
    uploadVideoThumbnail,
    captureVideoThumbnail,
  } = useStreamSocket();

  const [activeTab, setActiveTab] = useState<NavTab>('dashboard');
  const [selectedStreamId, setSelectedStreamId] = useState<string>('');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [toast, setToast] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const effectiveStreamId =
    streams.some((s) => s.id === selectedStreamId) ? selectedStreamId : (streams[0]?.id ?? '');

  const activeNavMeta = NAV_ITEMS.find((item) => item.id === activeTab) ?? NAV_ITEMS[0];
  const liveCount = streams.filter((s) => s.status === 'LIVE').length;

  const notify = (kind: 'success' | 'error', text: string) => {
    setToast({ kind, text });
    window.setTimeout(() => {
      setToast((current) => (current?.text === text ? null : current));
    }, 4500);
  };

  const storageUsedBytes = system?.storageUsedBytes ?? 0;
  const storageLimitBytes = system?.storageLimitBytes ?? 10240 * 1024 * 1024;
  const maxUploadBytes = system?.maxUploadBytes ?? 2048 * 1024 * 1024;
  const storagePct =
    storageLimitBytes > 0 ? Math.min(100, Math.round((storageUsedBytes / storageLimitBytes) * 100)) : 0;

  const handleSelectNav = (tab: NavTab) => {
    setActiveTab(tab);
    setMobileMenuOpen(false);
  };

  const sidebarContent = (
    <div className="flex h-full flex-col justify-between bg-[#0D0F14] border-r border-white/[0.08]">
      <div>
        {/* Brand Wordmark */}
        <div className="flex h-16 items-center justify-between border-b border-white/[0.08] px-5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-rose-600 text-white">
              <Radio className="h-4 w-4" />
            </div>
            <span className="font-display text-base font-bold tracking-tight text-zinc-100 whitespace-nowrap">
              LoopCast Studio
            </span>
          </div>
          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            className="rounded-md p-1 text-zinc-400 hover:text-zinc-200 lg:hidden cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Navigation Links */}
        <nav className="space-y-1 p-3" aria-label="Primary Sidebar Navigation">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleSelectNav(item.id)}
                className={`flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-sm font-medium transition-colors cursor-pointer ${
                  active
                    ? 'bg-white/[0.08] text-zinc-100'
                    : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
                }`}
              >
                <span className="flex items-center gap-3 whitespace-nowrap">
                  <Icon className={`h-4 w-4 ${active ? 'text-rose-400' : 'text-zinc-500'}`} />
                  {item.label}
                </span>
                {item.id === 'streams' && liveCount > 0 && (
                  <span className="font-mono text-xs text-rose-400 tabular-nums">{liveCount} live</span>
                )}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Storage Quota Footer */}
      <div className="border-t border-white/[0.08] p-4 space-y-2.5">
        <div className="flex items-center justify-between text-xs">
          <span className="flex items-center gap-1.5 text-zinc-400">
            <HardDrive className="h-3.5 w-3.5 text-zinc-500" />
            Disk Storage
          </span>
          <span className="font-mono text-zinc-300 tabular-nums">{storagePct}%</span>
        </div>
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
          <div
            className="h-full bg-rose-500 transition-[width]"
            style={{ width: `${storagePct}%` }}
          />
        </div>
        <p className="font-mono text-[11px] text-zinc-500 tabular-nums">
          {formatBytes(storageUsedBytes)} / {formatBytes(storageLimitBytes)}
        </p>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-[#090A0D] text-zinc-100 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block lg:w-[260px] lg:shrink-0 lg:sticky lg:top-0 lg:h-screen">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer Sidebar */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-sm"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-10 w-[260px] max-w-[80vw] h-full">{sidebarContent}</aside>
        </div>
      )}

      {/* Main Content Shell */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Bar */}
        <header className="sticky top-0 z-30 flex h-16 items-center justify-between gap-4 border-b border-white/[0.08] bg-[#090A0D]/90 px-4 sm:px-6 backdrop-blur-md">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              aria-label="Open navigation menu"
              onClick={() => setMobileMenuOpen(true)}
              className="rounded-lg border border-white/[0.08] p-2 text-zinc-300 hover:bg-white/[0.06] lg:hidden cursor-pointer"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="text-zinc-500 hidden sm:inline whitespace-nowrap">Console</span>
              <span className="text-zinc-600 hidden sm:inline">/</span>
              <span className="font-display font-semibold text-zinc-100 truncate">
                {activeNavMeta.label}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-4 shrink-0">
            {/* Real WebSocket Link Status */}
            <div className="flex items-center gap-2 text-xs text-zinc-400">
              {wsState === 'connected' ? (
                <>
                  <Wifi className="h-3.5 w-3.5 text-emerald-400" />
                  <span className="hidden sm:inline">Live Sync</span>
                </>
              ) : (
                <>
                  <WifiOff className="h-3.5 w-3.5 text-amber-400" />
                  <span className="hidden sm:inline text-amber-300">Reconnecting...</span>
                </>
              )}
              <span className="hidden md:inline text-zinc-700">·</span>
              <span className="hidden md:inline-flex items-center gap-1 font-mono text-zinc-300">
                <Activity className="h-3.5 w-3.5 text-zinc-500" />
                {liveCount} Live
              </span>
            </div>

            <button
              type="button"
              onClick={() => handleSelectNav('library')}
              className="rounded-lg border border-white/[0.12] bg-white/[0.05] px-3.5 py-2 text-xs font-medium text-zinc-100 transition-colors hover:bg-white/[0.1] whitespace-nowrap shrink-0 cursor-pointer"
            >
              Upload Video
            </button>
          </div>
        </header>

        {/* Main Viewport */}
        <main className="flex-1 px-4 py-6 sm:px-6 lg:px-8 max-w-[1440px] w-full mx-auto">
          {!isLoaded ? (
            <div className="space-y-4">
              <div className="h-28 animate-pulse rounded-xl border border-white/[0.06] bg-white/[0.02]" />
              <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
                <div className="h-96 animate-pulse rounded-xl border border-white/[0.06] bg-white/[0.02] xl:col-span-7" />
                <div className="h-96 animate-pulse rounded-xl border border-white/[0.06] bg-white/[0.02] xl:col-span-5" />
              </div>
            </div>
          ) : (
            <>
              {activeTab === 'dashboard' && (
                <DashboardView
                  streams={streams}
                  selectedStreamId={effectiveStreamId}
                  onSelectStream={setSelectedStreamId}
                  videos={videos}
                  logsByStream={logsByStream}
                  maxUploadBytes={maxUploadBytes}
                  onSaveConfig={updateStreamConfig}
                  onStartStream={startStream}
                  onStopStream={stopStream}
                  onRestartStream={restartStream}
                  onClearLogs={clearLogs}
                  onUploadVideo={uploadVideoWithProgress}
                  onUploadStreamThumbnail={uploadStreamThumbnail}
                  onDeleteStreamThumbnail={deleteStreamThumbnail}
                  onNotify={notify}
                />
              )}

              {activeTab === 'streams' && (
                <MyStreamsView
                  streams={streams}
                  videos={videos}
                  defaultRtmpUrl={settings?.defaultRtmpUrl ?? 'rtmps://a.rtmps.youtube.com/live2'}
                  onCreateStream={createStream}
                  onDeleteStream={deleteStream}
                  onStartStream={startStream}
                  onStopStream={stopStream}
                  onRestartStream={restartStream}
                  onOpenInDashboard={(id) => {
                    setSelectedStreamId(id);
                    setActiveTab('dashboard');
                  }}
                  onNotify={notify}
                />
              )}

              {activeTab === 'library' && (
                <VideoLibraryView
                  videos={videos}
                  streams={streams}
                  selectedStreamId={effectiveStreamId}
                  storageUsedBytes={storageUsedBytes}
                  storageLimitBytes={storageLimitBytes}
                  maxUploadBytes={maxUploadBytes}
                  onUploadVideo={uploadVideoWithProgress}
                  onDeleteVideo={deleteVideo}
                  onSelectForStream={async (streamId, vidId) => {
                    await updateStreamConfig(streamId, { videoId: vidId });
                  }}
                  onUploadVideoThumbnail={uploadVideoThumbnail}
                  onCaptureVideoThumbnail={captureVideoThumbnail}
                  onNotify={notify}
                />
              )}

              {activeTab === 'history' && <HistoryView history={history} />}

              {activeTab === 'settings' && (
                <SettingsView
                  settings={settings}
                  system={system}
                  onUpdateSettings={updateSettings}
                  onNotify={notify}
                />
              )}
            </>
          )}
        </main>
      </div>

      {/* Toast Notification */}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 flex items-center gap-3 rounded-lg border px-4 py-3 text-xs font-medium shadow-xl backdrop-blur-md ${
            toast.kind === 'error'
              ? 'border-red-500/35 bg-[#1B1012]/95 text-red-200'
              : 'border-emerald-500/35 bg-[#0F1B16]/95 text-emerald-200'
          }`}
        >
          <span>{toast.text}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="text-zinc-400 hover:text-zinc-100 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
