import { Component, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class RootErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  public state: ErrorBoundaryState = { hasError: false, message: '' };

  public static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, message: error.message || 'Unexpected rendering error.' };
  }

  public componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('UI ErrorBoundary caught error:', error, info);
    const msg = (error?.message || '').toLowerCase();
    const isChunkErr =
      msg.includes('dynamically imported module') || msg.includes('loading chunk');
    if (isChunkErr) {
      try {
        const key = 'loopcast_chunk_reload_at';
        const last = Number(window.sessionStorage.getItem(key) || '0');
        if (Date.now() - last > 10_000) {
          window.sessionStorage.setItem(key, String(Date.now()));
          window.location.reload();
        }
      } catch {
        // ignore sessionStorage errors
      }
    }
  }

  public render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#090A0D] text-zinc-100 flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-xl border border-red-500/30 bg-[#111318] p-6 space-y-3">
            <h1 className="text-base font-semibold text-zinc-100">Unable to render console</h1>
            <p className="text-xs font-mono text-red-300 break-words">{this.state.message}</p>
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => this.setState({ hasError: false, message: '' })}
                className="rounded-lg border border-white/[0.12] bg-white/[0.06] px-4 py-2 text-xs font-semibold text-zinc-200 hover:bg-white/[0.1] cursor-pointer"
              >
                Retry Render
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 cursor-pointer"
              >
                Reload Page
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <RootErrorBoundary>
    <App />
  </RootErrorBoundary>,
);
