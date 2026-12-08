import type { ActiveRoute } from '../types';
import { MAX_ROUTE_WAYPOINTS } from './route';

export interface ShortRouteShareResult {
  id: string;
  url: string;
}

const shortUrlCache = new Map<string, ShortRouteShareResult>();
const shortUrlPending = new Map<string, Promise<ShortRouteShareResult | null>>();

export const isIosShareDevice = () =>
  /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export async function createShortRouteShareUrl(
  apiBase: string,
  route: ActiveRoute,
  signal?: AbortSignal,
): Promise<ShortRouteShareResult | null> {
  const base = apiBase.trim().replace(/\/+$/, '');
  if (!base || signal?.aborted) return null;

  const payload = {
    rs: `${route.start.lat.toFixed(5)},${route.start.lng.toFixed(5)}`,
    rsn: (route.start.label ?? '').trim().slice(0, 60) || '출발지',
    rg: `${route.goal.lat.toFixed(5)},${route.goal.lng.toFixed(5)}`,
    rgn: (route.goal.label ?? '').trim().slice(0, 60) || '도착지',
    ro: route.option,
    rw: route.waypoints.slice(0, MAX_ROUTE_WAYPOINTS).map(
      (wp) =>
        `${wp.lat.toFixed(5)},${wp.lng.toFixed(5)},${(wp.statId ?? '').trim()},${(wp.label ?? '').trim().slice(0, 60) || '경유지'}`,
    ),
  };
  const cacheKey = `${base}|${JSON.stringify(payload)}`;
  const cached = shortUrlCache.get(cacheKey);
  if (cached) return cached;

  let pending = shortUrlPending.get(cacheKey);
  if (!pending) {
    pending = fetch(`${base}/share/route`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    })
      .then(async (res) => {
        if (!res.ok) return null;
        const data = (await res.json()) as { ok?: boolean; id?: unknown; url?: unknown };
        if (
          data.ok &&
          typeof data.id === 'string' &&
          /^[0-9A-Za-z]{6,24}$/.test(data.id) &&
          typeof data.url === 'string' &&
          /^https?:\/\//i.test(data.url)
        ) {
          const result = { id: data.id, url: data.url };
          shortUrlCache.set(cacheKey, result);
          return result;
        }
        return null;
      })
      .catch(() => null)
      .finally(() => {
        shortUrlPending.delete(cacheKey);
      });
    shortUrlPending.set(cacheKey, pending);
  }

  const result = await pending;
  if (signal?.aborted) return null;
  return result;
}
