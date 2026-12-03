import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Cpu, HardDrive, Save, Server, Shield } from 'lucide-react';
import type { PlatformSettings, SystemInfo } from '../types/streaming';
import { formatBytes, formatDuration } from '../utils/format';

interface SettingsViewProps {
  settings: PlatformSettings | null;
  system: SystemInfo | null;
  onUpdateSettings: (patch: Partial<PlatformSettings>) => Promise<PlatformSettings>;
  onNotify: (kind: 'success' | 'error', text: string) => void;
}

export function SettingsView({
  settings,
  system,
  onUpdateSettings,
  onNotify,
}: SettingsViewProps) {
  const [defaultRtmpUrl, setDefaultRtmpUrl] = useState('rtmps://a.rtmps.youtube.com/live2');
  const [autoReconnectDefault, setAutoReconnectDefault] = useState(true);
  const [maxReconnectAttempts, setMaxReconnectAttempts] = useState(0);
  const [reconnectBaseDelaySec, setReconnectBaseDelaySec] = useState(4);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!settings) return;
    setDefaultRtmpUrl(settings.defaultRtmpUrl);
    setAutoReconnectDefault(settings.autoReconnectDefault);
    setMaxReconnectAttempts(settings.maxReconnectAttempts);
    setReconnectBaseDelaySec(settings.reconnectBaseDelaySec);
  }, [settings]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await onUpdateSettings({
        defaultRtmpUrl: defaultRtmpUrl.trim(),
        autoReconnectDefault,
        maxReconnectAttempts,
        reconnectBaseDelaySec,
      });
      onNotify('success', 'Platform settings updated.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to update settings.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display text-xl font-semibold text-zinc-100">Settings & Diagnostics</h2>
        <p className="text-sm text-zinc-400">
          Configure reconnection defaults, inspect FFmpeg server readiness, and review storage quotas.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-start">
        {/* Platform Broadcast Defaults */}
        <form
          onSubmit={(e) => void handleSave(e)}
          className="rounded-xl border border-white/[0.08] bg-[#111318] p-5 space-y-4 lg:col-span-6"
        >
          <div className="border-b border-white/[0.08] pb-3">
            <h3 className="font-display text-base font-semibold text-zinc-100">
              Worker & Reconnection Policy
            </h3>
            <p className="text-xs text-zinc-400 mt-0.5">
              Applied to new stream channels and automatic failure recovery
            </p>
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-300 mb-1.5">
              Default YouTube RTMP Ingest URL
            </label>
            <input
              type="text"
              required
              value={defaultRtmpUrl}
              onChange={(e) => setDefaultRtmpUrl(e.target.value)}
              className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 font-mono text-xs text-zinc-100 focus:border-rose-500/60 focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                Max Reconnect Attempts
              </label>
              <input
                type="number"
                min={0}
                max={100}
                value={maxReconnectAttempts}
                onChange={(e) => setMaxReconnectAttempts(Number.parseInt(e.target.value, 10) || 0)}
                className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 font-mono text-xs text-zinc-100 focus:border-rose-500/60 focus:outline-none"
              />
              <p className="mt-1 text-[11px] text-zinc-500">0 = unlimited 24/7 recovery retries</p>
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                Base Retry Delay (seconds)
              </label>
              <input
                type="number"
                min={2}
                max={60}
                value={reconnectBaseDelaySec}
                onChange={(e) => setReconnectBaseDelaySec(Number.parseInt(e.target.value, 10) || 4)}
                className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C10] px-3 py-2 font-mono text-xs text-zinc-100 focus:border-rose-500/60 focus:outline-none"
              />
              <p className="mt-1 text-[11px] text-zinc-500">Exponential backoff capped at 30s</p>
            </div>
          </div>

          <label className="flex items-center justify-between gap-3 rounded-lg border border-white/[0.08] bg-white/[0.02] px-3.5 py-2.5 cursor-pointer">
            <div>
              <p className="text-xs font-medium text-zinc-200">Enable Auto-Reconnect by Default</p>
              <p className="text-[11px] text-zinc-500">
                Automatically recover streams after transient network drops
              </p>
            </div>
            <input
              type="checkbox"
              checked={autoReconnectDefault}
              onChange={(e) => setAutoReconnectDefault(e.target.checked)}
              className="h-4 w-4 accent-rose-600"
            />
          </label>

          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50 cursor-pointer"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? 'Saving...' : 'Save Settings'}
          </button>
        </form>

        {/* Server & FFmpeg Diagnostics */}
        <section className="rounded-xl border border-white/[0.08] bg-[#111318] p-5 space-y-4 lg:col-span-6">
          <div className="border-b border-white/[0.08] pb-3">
            <h3 className="font-display text-base font-semibold text-zinc-100">
              Backend Streaming Engine Diagnostics
            </h3>
            <p className="text-xs text-zinc-400 mt-0.5">
              Live server capabilities, FFmpeg binary status, and storage quotas
            </p>
          </div>

          {system ? (
            <div className="divide-y divide-white/[0.06] text-xs">
              <div className="flex items-center justify-between py-2.5">
                <span className="flex items-center gap-2 text-zinc-400">
                  <Cpu className="h-3.5 w-3.5" />
                  FFmpeg Engine
                </span>
                <span
                  className={`inline-flex items-center gap-1.5 font-mono ${
                    system.ffmpegAvailable ? 'text-emerald-400' : 'text-red-400'
                  }`}
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  {system.ffmpegAvailable ? `v${system.ffmpegVersion}` : 'Missing'}
                </span>
              </div>

              <div className="flex items-center justify-between py-2.5">
                <span className="flex items-center gap-2 text-zinc-400">
                  <Server className="h-3.5 w-3.5" />
                  FFprobe Inspector
                </span>
                <span className="font-mono text-zinc-200">
                  {system.ffprobeAvailable ? `v${system.ffmpegVersion}` : 'Missing'}
                </span>
              </div>

              {typeof system.cpuCount === 'number' && (
                <div className="flex items-center justify-between py-2.5">
                  <span className="text-zinc-400">Server CPU Cores</span>
                  <span className="font-mono text-zinc-200 tabular-nums">
                    {system.cpuCount} vCPU{system.cpuCount === 1 ? '' : 's'}
                  </span>
                </div>
              )}

              <div className="flex items-center justify-between py-2.5">
                <span className="flex items-center gap-2 text-zinc-400">
                  <Shield className="h-3.5 w-3.5" />
                  Stream Key Encryption
                </span>
                <span className="font-mono text-emerald-400">
                  AES-256-GCM ({system.encryptionMode === 'env-secret' ? 'ENV Secret' : 'Master Key File'})
                </span>
              </div>

              <div className="flex items-center justify-between py-2.5">
                <span className="flex items-center gap-2 text-zinc-400">
                  <HardDrive className="h-3.5 w-3.5" />
                  Storage Used / Quota
                </span>
                <span className="font-mono text-zinc-200 tabular-nums">
                  {formatBytes(system.storageUsedBytes)} / {formatBytes(system.storageLimitBytes)}
                </span>
              </div>

              <div className="flex items-center justify-between py-2.5">
                <span className="text-zinc-400">Max Single File Upload</span>
                <span className="font-mono text-zinc-200 tabular-nums">
                  {formatBytes(system.maxUploadBytes)}
                </span>
              </div>

              <div className="flex items-center justify-between py-2.5">
                <span className="text-zinc-400">Active FFmpeg Workers</span>
                <span className="font-mono text-zinc-200 tabular-nums">
                  {system.activeWorkersCount}
                </span>
              </div>

              <div className="flex items-center justify-between py-2.5">
                <span className="text-zinc-400">Hosting Environment</span>
                <span
                  className={`font-mono ${
                    system.isEphemeralPreview ? 'text-amber-300' : 'text-emerald-400'
                  }`}
                >
                  {system.hostingEnvironment ??
                    (system.isEphemeralPreview ? 'Ephemeral Preview Sandbox' : 'Dedicated Server')}
                </span>
              </div>

              <div className="flex items-center justify-between py-2.5">
                <span className="text-zinc-400">Node.js Runtime & Process Uptime</span>
                <span className="font-mono text-zinc-200 tabular-nums">
                  {system.nodeVersion} · {formatDuration(system.uptimeSec)}
                </span>
              </div>
            </div>
          ) : (
            <p className="text-xs text-zinc-500">Loading server diagnostics...</p>
          )}
        </section>
      </div>

      {/* Deployment & Environment Architecture Notes */}
      <section className="rounded-xl border border-white/[0.08] bg-[#111318] p-5 space-y-3">
        <h3 className="font-display text-sm font-semibold text-zinc-100">
          Production Server & Deployment Requirements
        </h3>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3 text-xs text-zinc-400">
          <div className="rounded-lg border border-white/[0.06] bg-black/25 p-3.5 space-y-1.5">
            <p className="font-medium text-zinc-200">Required System Packages</p>
            <p>
              Host container or VM must include <span className="font-mono text-zinc-300">ffmpeg</span> and{' '}
              <span className="font-mono text-zinc-300">ffprobe</span> compiled with{' '}
              <span className="font-mono text-zinc-300">libx264</span> and{' '}
              <span className="font-mono text-zinc-300">aac</span>, plus persistent disk storage mounted to{' '}
              <span className="font-mono text-zinc-300">storage/videos</span> and{' '}
              <span className="font-mono text-zinc-300">data/</span>.
            </p>
          </div>
          <div className="rounded-lg border border-white/[0.06] bg-black/25 p-3.5 space-y-1.5">
            <p className="font-medium text-zinc-200">Environment Variables</p>
            <p>
              Configure <span className="font-mono text-zinc-300">STREAM_KEY_SECRET</span> (32+ chars) for key encryption,{' '}
              <span className="font-mono text-zinc-300">MAX_UPLOAD_MB</span>,{' '}
              <span className="font-mono text-zinc-300">MAX_STORAGE_MB</span>, and{' '}
              <span className="font-mono text-zinc-300">PORT=3000</span>.
            </p>
          </div>
          <div className="rounded-lg border border-white/[0.06] bg-black/25 p-3.5 space-y-1.5">
            <p className="font-medium text-zinc-200">Always-On Process Hosting</p>
            <p>
              Deploy on an always-on VM, Docker container, or Cloud Run instance with CPU always allocated (no scale-to-zero) so FFmpeg workers run continuously 24/7 independent of user browsers.
            </p>
          </div>
        </div>
        {system?.isEphemeralPreview && (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-100">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div className="space-y-1">
              <p className="font-semibold">Why Preview Streams Stop After ~7–9 Hours</p>
              <p className="text-amber-200/85 leading-relaxed">
                You are currently running inside an ephemeral preview sandbox whose container and temporary disk are automatically recycled every ~7–9 hours. For true 24/7 continuous broadcasts, deploy with the included{' '}
                <span className="font-mono text-amber-100">Dockerfile</span>,{' '}
                <span className="font-mono text-amber-100">fly.toml</span>, or{' '}
                <span className="font-mono text-amber-100">render.yaml</span> on an always-on host (Fly.io, Railway, Render, or a VPS) with persistent storage mounted to{' '}
                <span className="font-mono text-amber-100">/app/data</span> and{' '}
                <span className="font-mono text-amber-100">/app/storage</span>.
              </p>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
