import { Suspense, lazy, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Film,
  HardDrive,
  History,
  LayoutDashboard,
  Menu,
  Radio,
  RefreshCw,
  Server,
  Settings,
  Tv,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { DashboardView } from './components/DashboardView';
import { useLocalStorageState } from './hooks/useLocalStorageState';
import { useStreamSocket } from './hooks/useStreamSocket';
import { formatBytes } from './utils/format';

const HistoryView = lazy(() =>
  import('./components/HistoryView').then((m) => ({ default: m.HistoryView })),
);
const MyStreamsView = lazy(() =>
  import('./components/MyStreamsView').then((m) => ({ default: m.MyStreamsView })),
);
const SettingsView = lazy(() =>
  import('./components/SettingsView').then((m) => ({ default: m.SettingsView })),
);
const VideoLibraryView = lazy(() =>
  import('./components/VideoLibraryView').then((m) => ({ default: m.VideoLibraryView })),
);

type NavTab = 'dashboard' | 'streams' | 'library' | 'history' | 'settings';

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'streams', label: 'My Streams', icon: Tv },
  { id: 'library', label: 'Video Library', icon: Film },
  { id: 'history', label: 'Streaming History', icon: History },
  { id: 'settings', label: 'Settings', icon: Settings },
];

const isValidNavTab = (value: unknown): value is NavTab =>
  value === 'dashboard' ||
  value === 'streams' ||
  value === 'library' ||
  value === 'history' ||
  value === 'settings';

const isStringValue = (value: unknown): value is string => typeof value === 'string';

export default function App() {
  const {
    wsState,
    isLoaded,
    connectionError,
    isStaticHostDetected,
    backendUrl,
    retryConnection,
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
    fetchYoutubeBroadcasts,
    pushThumbnailToYoutube,
  } = useStreamSocket();

  const [activeTab, setActiveTab] = useLocalStorageState<NavTab>(
    'loopcast_active_tab_v1',
    'dashboard',
    isValidNavTab,
  );
  const [selectedStreamId, setSelectedStreamId] = useLocalStorageState<string>(
    'loopcast_selected_stream_id_v1',
    '',
    isStringValue,
  );
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [toast, setToast] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [customBackendInput, setCustomBackendInput] = useState<string>(backendUrl);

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
            connectionError ? (
              <div className="mx-auto max-w-2xl rounded-2xl border border-amber-500/25 bg-[#12151C] p-6 sm:p-8 shadow-xl space-y-5">
                <div className="flex items-start gap-3.5">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-500/15 text-amber-400">
                    <AlertTriangle className="h-5 w-5" />
                  </div>
                  <div className="space-y-1.5">
                    <h1 className="font-display text-lg font-semibold text-zinc-100">
                      {isStaticHostDetected
                        ? 'Streaming Backend Not Running on This Host'
                        : 'Unable to Reach Streaming Backend'}
                    </h1>
                    <p className="text-sm text-zinc-300 leading-relaxed">{connectionError}</p>
                  </div>
                </div>

                <div className="rounded-xl border border-white/[0.08] bg-black/30 p-4 space-y-2.5 text-xs text-zinc-300 leading-relaxed">
                  <p className="font-semibold text-zinc-100 flex items-center gap-2">
                    <Server className="h-4 w-4 text-rose-400" />
                    Why this happens &amp; how to fix it
                  </p>
                  <ul className="list-disc pl-5 space-y-1.5 text-zinc-400">
                    <li>
                      <strong className="text-zinc-200">Netlify / GitHub Pages / static hosts</strong>{' '}
                      only serve frontend HTML/JS files and cannot run the{' '}
                      <code className="text-zinc-200">server.ts</code> Node.js engine, WebSockets,
                      or 24/7 <strong className="text-zinc-200">FFmpeg</strong> processes.
                    </li>
                    <li>
                      Deploy this full GitHub repository using the included{' '}
                      <code className="text-zinc-200">Dockerfile</code> on a persistent host with
                      FFmpeg such as <strong className="text-zinc-200">Railway</strong>,{' '}
                      <strong className="text-zinc-200">Render</strong>,{' '}
                      <strong className="text-zinc-200">Fly.io</strong>, or a Linux VPS, or use{' '}
                      <strong className="text-zinc-200">AI Studio Deploy</strong>.
                    </li>
                  </ul>
                </div>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    retryConnection(customBackendInput);
                  }}
                  className="space-y-3 border-t border-white/[0.08] pt-4"
                >
                  <label
                    htmlFor="backend-url-input"
                    className="block text-xs font-medium text-zinc-300"
                  >
                    Connect to a running Backend Server URL (optional)
                  </label>
                  <div className="flex flex-col sm:flex-row gap-2.5">
                    <input
                      id="backend-url-input"
                      type="url"
                      value={customBackendInput}
                      onChange={(e) => setCustomBackendInput(e.target.value)}
                      placeholder="https://your-streaming-backend.up.railway.app"
                      className="flex-1 rounded-lg border border-white/[0.12] bg-[#090A0D] px-3.5 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-rose-500 focus:outline-none"
                    />
                    <button
                      type="submit"
                      className="inline-flex items-center justify-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 whitespace-nowrap cursor-pointer"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      Connect &amp; Retry
                    </button>
                    {backendUrl && (
                      <button
                        type="button"
                        onClick={() => {
                          setCustomBackendInput('');
                          retryConnection(null);
                        }}
                        className="rounded-lg border border-white/[0.12] px-3.5 py-2 text-xs font-medium text-zinc-300 hover:bg-white/[0.06] whitespace-nowrap cursor-pointer"
                      >
                        Reset
                      </button>
                    )}
                  </div>
                </form>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="h-28 animate-pulse rounded-xl border border-white/[0.06] bg-white/[0.02]" />
                <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
                  <div className="h-96 animate-pulse rounded-xl border border-white/[0.06] bg-white/[0.02] xl:col-span-7" />
                  <div className="h-96 animate-pulse rounded-xl border border-white/[0.06] bg-white/[0.02] xl:col-span-5" />
                </div>
              </div>
            )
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
                  onFetchYoutubeBroadcasts={fetchYoutubeBroadcasts}
                  onPushYoutubeThumbnail={pushThumbnailToYoutube}
                  onNotify={notify}
                />
              )}

              <Suspense
                fallback={
                  <div className="h-64 animate-pulse rounded-xl border border-white/[0.06] bg-white/[0.02]" />
                }
              >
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
              </Suspense>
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
