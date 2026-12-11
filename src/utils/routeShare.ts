import type { ActiveRoute, Coordinates } from '../types';
import { MAX_ROUTE_WAYPOINTS } from './route';

const KAKAO_SDK_URL = 'https://t1.kakaocdn.net/kakao_js_sdk/2.7.9/kakao.min.js';
const KAKAO_KEY = import.meta.env.VITE_KAKAO_JS_KEY?.trim();

type KakaoShareLink = {
  mobileWebUrl: string;
  webUrl: string;
};

type KakaoSdk = {
  init(key: string): void;
  isInitialized(): boolean;
  Share: {
    sendDefault(settings: {
      objectType: 'text';
      text: string;
      link: KakaoShareLink;
      buttons?: Array<{
        title: string;
        link: KakaoShareLink;
      }>;
    }): void;
    sendScrap(settings: {
      requestUrl: string;
      templateId?: number;
      templateArgs?: Record<string, string>;
    }): void;
  };
};

export interface ShortRouteShareResult {
  id: string;
  url: string;
}

let kakaoSdkPromise: Promise<KakaoSdk> | undefined;
const shortUrlCache = new Map<string, ShortRouteShareResult>();
const shortUrlPending = new Map<string, Promise<ShortRouteShareResult | null>>();

export const isIosShareDevice = () =>
  /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export function loadKakaoShare(): Promise<KakaoSdk> | undefined {
  if (!KAKAO_KEY) return undefined;
  const key = KAKAO_KEY;
  kakaoSdkPromise ??= new Promise<KakaoSdk>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = KAKAO_SDK_URL;
    script.integrity = 'sha384-JpLApTkB8lPskhVMhT+m5Ln8aHlnS0bsIexhaak0jOhAkMYedQoVghPfSpjNi9K1';
    script.crossOrigin = 'anonymous';
    script.onload = () => {
      try {
        const sdk = (window as Window & { Kakao?: KakaoSdk }).Kakao;
        if (!sdk) throw new Error('카카오톡 공유 SDK를 불러오지 못했습니다');
        if (!sdk.isInitialized()) sdk.init(key);
        resolve(sdk);
      } catch (error) {
        reject(error);
      }
    };
    script.onerror = () => reject(new Error('카카오톡 공유 SDK를 불러오지 못했습니다'));
    document.head.append(script);
  });
  return kakaoSdkPromise;
}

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

export function buildSmsShareUrl(title: string, url: string, ios: boolean): string {
  return `sms:${ios ? '&' : '?'}body=${encodeURIComponent(`${title}\n${url}`)}`;
}

export function formatTeslaCoordinates(point: Coordinates): string {
  return `${Number(point.lat.toFixed(6))}, ${Number(point.lng.toFixed(6))}`;
}

export function shareCoordinatesToTesla(
  point: Coordinates,
  onFeedback?: (message: string) => void,
): void {
  const coords = formatTeslaCoordinates(point);
  const copyFallback = () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(coords).then(
        () => onFeedback?.('좌표가 복사되었습니다.'),
        () => onFeedback?.('좌표를 복사하지 못했습니다.'),
      );
      return;
    }
    onFeedback?.('좌표를 복사하지 못했습니다.');
  };

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      void navigator.share({ text: coords }).catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        copyFallback();
      });
      return;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
    }
  }

  copyFallback();
}
