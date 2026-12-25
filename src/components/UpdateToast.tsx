import { useEffect, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';

// Vite changes these URLs when the app changes, independent of charging data syncs.
function appVersion(doc: Document) {
  const script = doc.querySelector('script[type="module"][src]')?.getAttribute('src');
  const style = doc.querySelector('link[rel="stylesheet"][href]')?.getAttribute('href');
  return script && style ? JSON.stringify([script, style]) : null;
}

export function UpdateToast() {
  const [available, setAvailable] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);

  useEffect(() => {
    const current = appVersion(document);
    if (!current) return;
    let pending: AbortController | undefined;

    async function check() {
      if (document.hidden || pending) return;
      const controller = new AbortController();
      pending = controller;
      const timeout = window.setTimeout(() => controller.abort(), 15000);
      try {
        const response = await fetch(import.meta.env.BASE_URL, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok || !response.headers.get('content-type')?.includes('text/html')) return;
        const html = await response.text();
        const latest = appVersion(new DOMParser().parseFromString(html, 'text/html'));
        if (latest && !controller.signal.aborted) {
          setAvailable(latest === current ? null : latest);
        }
      } catch {
        // Keep the current map usable offline and retry on the next check.
      } finally {
        window.clearTimeout(timeout);
        pending = undefined;
      }
    }

    void check();
    const timer = window.setInterval(check, 5 * 60_000);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('online', check);
    return () => {
      pending?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('online', check);
    };
  }, []);

  return (
    <div role="status">
      {available && available !== dismissed && (
        <div className="update-toast">
          <button type="button" onClick={() => window.location.reload()}>
            <RefreshCw size={17} aria-hidden="true" />
            새 버전이 있어요
            <strong>새로고침</strong>
          </button>
          <button type="button" aria-label="업데이트 알림 닫기" onClick={() => setDismissed(available)}>
            <X size={18} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
