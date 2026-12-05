import type { ActiveRoute, Coordinates, RouteOption, RoutePoint } from '../types';
import { calcDistanceKm } from './geo';

export const ON_ROUTE_MAX_KM = 0.3;

export type RouteSide = 'right' | 'left' | 'center';

export interface RouteVertex {
  lat: number;
  lng: number;
  cumKm: number;
}

export interface RouteIndex {
  vertices: RouteVertex[];
  totalKm: number;
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
  refLatRad: number;
  cosRefLat: number;
}

const KM_PER_DEG_LAT = 111.32;

/**
 * Builds a decimated polyline index with cumulative distances along the route
 * so station offset, direction side, and progress checks run quickly in the browser.
 */
export function buildRouteIndex(path: [number, number][]): RouteIndex | null {
  if (!Array.isArray(path) || path.length < 2) return null;

  const vertices: RouteVertex[] = [];
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;

  let prevKept: Coordinates | null = null;
  let cumKm = 0;

  for (let i = 0; i < path.length; i++) {
    const pt = path[i];
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const lng = Number(pt[0]);
    const lat = Number(pt[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;

    const current: Coordinates = { lat, lng };
    const isLast = i === path.length - 1;

    if (!prevKept) {
      vertices.push({ lat, lng, cumKm: 0 });
      prevKept = current;
      continue;
    }

    const segKm = calcDistanceKm(prevKept, current);
    if (!isLast && segKm < 0.15) {
      continue;
    }

    cumKm += segKm;
    vertices.push({ lat, lng, cumKm });
    prevKept = current;
  }

  if (vertices.length < 2) return null;

  const refLatRad = (((minLat + maxLat) / 2) * Math.PI) / 180;
  return {
    vertices,
    totalKm: vertices[vertices.length - 1].cumKm,
    minLat,
    maxLat,
    minLng,
    maxLng,
    refLatRad,
    cosRefLat: Math.cos(refLatRad),
  };
}

/**
 * Computes minimum perpendicular distance (km), cumulative progress (km),
 * and side relative to travel direction ('right' = driving side in KR, 'left' = opposite).
 */
export function measureStationOnRoute(
  station: Coordinates,
  routeIndex: RouteIndex,
  maxCheckKm = 30,
): { offsetKm: number; progressKm: number; side: RouteSide } | null {
  const latMargin = maxCheckKm / KM_PER_DEG_LAT + 0.05;
  const lngMargin = maxCheckKm / (KM_PER_DEG_LAT * Math.max(0.2, routeIndex.cosRefLat)) + 0.05;

  if (
    station.lat < routeIndex.minLat - latMargin ||
    station.lat > routeIndex.maxLat + latMargin ||
    station.lng < routeIndex.minLng - lngMargin ||
    station.lng > routeIndex.maxLng + lngMargin
  ) {
    return null;
  }

  const kmPerDegLng = KM_PER_DEG_LAT * routeIndex.cosRefLat;
  const px = station.lng * kmPerDegLng;
  const py = station.lat * KM_PER_DEG_LAT;

  const { vertices } = routeIndex;
  let bestDistSq = Infinity;
  let bestProgressKm = 0;
  let bestCross = 0;

  let ax = vertices[0].lng * kmPerDegLng;
  let ay = vertices[0].lat * KM_PER_DEG_LAT;

  for (let i = 0; i < vertices.length - 1; i++) {
    const a = vertices[i];
    const b = vertices[i + 1];
    const bx = b.lng * kmPerDegLng;
    const by = b.lat * KM_PER_DEG_LAT;

    const abx = bx - ax;
    const aby = by - ay;
    const abLenSq = abx * abx + aby * aby;

    let t = 0;
    if (abLenSq > 1e-12) {
      t = ((px - ax) * abx + (py - ay) * aby) / abLenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
    }

    const projX = ax + t * abx;
    const projY = ay + t * aby;
    const dx = px - projX;
    const dy = py - projY;
    const distSq = dx * dx + dy * dy;

    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestProgressKm = a.cumKm + t * (b.cumKm - a.cumKm);
      bestCross = abx * (py - ay) - aby * (px - ax);
    }

    ax = bx;
    ay = by;
  }

  const offsetKm = Math.sqrt(bestDistSq);
  const side: RouteSide = offsetKm <= 0.015 ? 'center' : bestCross < 0 ? 'right' : 'left';

  return {
    offsetKm,
    progressKm: bestProgressKm,
    side,
  };
}

/**
 * Excludes highway rest areas situated on the opposite-direction carriageway
 * (left side in right-hand traffic Korea), while keeping bidirectional integrated plazas.
 */
export function isOppositeDirectionRestArea(stationName: string, side: RouteSide): boolean {
  if (side !== 'left') return false;
  if (!/휴게소|Rest Area/i.test(stationName)) return false;
  if (/덕평|Deokpyeong|내린천/i.test(stationName)) return false;
  return true;
}

function findVertexAtKm(vertices: RouteVertex[], targetKm: number): RouteVertex {
  let lo = 0;
  let hi = vertices.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (vertices[mid].cumKm < targetKm) lo = mid + 1;
    else hi = mid;
  }
  return vertices[lo];
}

/**
 * Estimates geometric detour overhead (km) of visiting a candidate station
 * between route progress (progressKm - 5km) and (progressKm + 5km).
 */
export function estimateDetourKm(
  station: Coordinates,
  routeIndex: RouteIndex,
  progressKm: number,
): number {
  const { vertices, totalKm } = routeIndex;
  const p1 = findVertexAtKm(vertices, Math.max(0, progressKm - 5));
  const p2 = findVertexAtKm(vertices, Math.min(totalKm, progressKm + 5));
  const baseSpan = Math.max(0, p2.cumKm - p1.cumKm);
  const viaStation = calcDistanceKm(p1, station) + calcDistanceKm(station, p2);
  return Math.max(0, viaStation - baseSpan);
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const totalMinutes = Math.max(1, Math.round(ms / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours <= 0) return `${minutes}분`;
  if (minutes === 0) return `${hours}시간`;
  return `${hours}시간 ${minutes}분`;
}

export function formatRouteDistanceM(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return '';
  if (meters < 1000) return `${Math.round(meters)}m`;
  const km = meters / 1000;
  if (km < 10) return `${km.toFixed(1)}km`;
  return `${Math.round(km)}km`;
}

export function formatDeltaDistanceM(meters: number): string {
  if (!Number.isFinite(meters) || meters <= 50) return '변동 없음';
  if (meters < 1000) return `+${Math.round(meters / 50) * 50}m`;
  const km = meters / 1000;
  if (km < 10) return `+${km.toFixed(1)}km`;
  return `+${Math.round(km)}km`;
}

export function formatDeltaDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '변동 없음';
  if (ms < 60000) return '+1분 미만';
  return `+${formatDurationMs(ms)}`;
}

export function formatWon(won: number): string {
  if (!Number.isFinite(won) || won <= 0) return '무료';
  return `${Math.round(won).toLocaleString('ko-KR')}원`;
}

const NAVER_APP_NAME = 'mhsong282828221212123123123.github.io';

function encodeQueryPairs(pairs: Array<[string, string]>): string {
  return pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

function isValidKoreaCoord(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= 32 &&
    lat <= 39.5 &&
    lng >= 124 &&
    lng <= 133
  );
}

/**
 * Builds an nmap://route/car URL preserving %20 spacing for Naver Map mobile app.
 */
export function buildNaverRouteAppUrl(route: ActiveRoute): string {
  const pairs: Array<[string, string]> = [
    ['slat', route.start.lat.toFixed(6)],
    ['slng', route.start.lng.toFixed(6)],
    ['sname', route.start.label || '출발지'],
  ];

  route.waypoints.slice(0, 5).forEach((wp, idx) => {
    const n = idx + 1;
    pairs.push([`v${n}lat`, wp.lat.toFixed(6)]);
    pairs.push([`v${n}lng`, wp.lng.toFixed(6)]);
    pairs.push([`v${n}name`, wp.label || `경유지 ${n}`]);
  });

  pairs.push(['dlat', route.goal.lat.toFixed(6)]);
  pairs.push(['dlng', route.goal.lng.toFixed(6)]);
  pairs.push(['dname', route.goal.label || '도착지']);
  pairs.push(['appname', NAVER_APP_NAME]);

  return `nmap://route/car?${encodeQueryPairs(pairs)}`;
}

export function buildKakaoRouteAppUrl(route: ActiveRoute): string {
  const parts: string[] = [
    `sp=${route.start.lat.toFixed(6)},${route.start.lng.toFixed(6)}`,
  ];

  route.waypoints.slice(0, 5).forEach((wp, idx) => {
    const key = idx === 0 ? 'vp' : `vp${idx + 1}`;
    parts.push(`${key}=${wp.lat.toFixed(6)},${wp.lng.toFixed(6)}`);
  });

  parts.push(`ep=${route.goal.lat.toFixed(6)},${route.goal.lng.toFixed(6)}`);
  parts.push('by=car');
  return `kakaomap://route?${parts.join('&')}`;
}

export function buildGoogleRouteWebUrl(route: ActiveRoute): string {
  const pairs: Array<[string, string]> = [
    ['api', '1'],
    ['origin', `${route.start.lat.toFixed(6)},${route.start.lng.toFixed(6)}`],
    ['destination', `${route.goal.lat.toFixed(6)},${route.goal.lng.toFixed(6)}`],
    ['travelmode', 'driving'],
  ];

  if (route.waypoints.length > 0) {
    pairs.push([
      'waypoints',
      route.waypoints
        .slice(0, 5)
        .map((wp) => `${wp.lat.toFixed(6)},${wp.lng.toFixed(6)}`)
        .join('|'),
    ]);
  }

  return `https://www.google.com/maps/dir/?${encodeQueryPairs(pairs)}`;
}

export function buildShareableRouteUrl(route: ActiveRoute, baseHref?: string): string {
  const fallbackOrigin =
    typeof window !== 'undefined'
      ? `${window.location.origin}${window.location.pathname}`
      : 'https://mhsong282828221212123123123.github.io/CT-NACS-MAP/';
  const url = new URL(baseHref || fallbackOrigin);
  const params = new URLSearchParams();
  params.set('route', '1');
  params.set('rs', `${route.start.lat.toFixed(5)},${route.start.lng.toFixed(5)}`);
  params.set('rsn', route.start.label || '출발지');
  params.set('rg', `${route.goal.lat.toFixed(5)},${route.goal.lng.toFixed(5)}`);
  params.set('rgn', route.goal.label || '도착지');
  params.set('ro', route.option);

  for (const wp of route.waypoints.slice(0, 5)) {
    params.append(
      'rw',
      `${wp.lat.toFixed(5)},${wp.lng.toFixed(5)},${wp.statId || ''},${wp.label || '경유지'}`,
    );
  }

  url.search = params.toString();
  url.hash = '';
  return url.toString();
}

export function parseSharedRouteFromSearch(search: string): {
  start: RoutePoint;
  goal: RoutePoint;
  waypoints: RoutePoint[];
  option: RouteOption;
} | null {
  if (!search) return null;
  const params = new URLSearchParams(search);
  if (params.get('route') !== '1') return null;

  const parsePair = (raw: string | null): Coordinates | null => {
    if (!raw) return null;
    const parts = raw.split(',');
    if (parts.length !== 2) return null;
    const lat = Number(parts[0].trim());
    const lng = Number(parts[1].trim());
    if (!isValidKoreaCoord(lat, lng)) return null;
    return { lat, lng };
  };

  const startCoord = parsePair(params.get('rs'));
  const goalCoord = parsePair(params.get('rg'));
  if (!startCoord || !goalCoord) return null;

  const rawOption = params.get('ro');
  const option: RouteOption =
    rawOption === 'trafast' || rawOption === 'traavoidtoll' || rawOption === 'traoptimal'
      ? rawOption
      : 'traoptimal';

  const waypoints: RoutePoint[] = [];
  for (const rawWp of params.getAll('rw').slice(0, 5)) {
    const firstComma = rawWp.indexOf(',');
    const secondComma = firstComma >= 0 ? rawWp.indexOf(',', firstComma + 1) : -1;
    const thirdComma = secondComma >= 0 ? rawWp.indexOf(',', secondComma + 1) : -1;
    if (firstComma < 0 || secondComma < 0) continue;

    const lat = Number(rawWp.slice(0, firstComma).trim());
    const lng = Number(rawWp.slice(firstComma + 1, secondComma).trim());
    if (!isValidKoreaCoord(lat, lng)) continue;

    const statId =
      thirdComma >= 0
        ? rawWp.slice(secondComma + 1, thirdComma).trim()
        : rawWp.slice(secondComma + 1).trim();
    const label = thirdComma >= 0 ? rawWp.slice(thirdComma + 1).trim() : '';

    waypoints.push({
      lat,
      lng,
      statId: statId || undefined,
      label: label || `경유지 ${waypoints.length + 1}`,
    });
  }

  return {
    start: {
      ...startCoord,
      label: params.get('rsn')?.trim() || '출발지',
    },
    goal: {
      ...goalCoord,
      label: params.get('rgn')?.trim() || '도착지',
    },
    waypoints,
    option,
  };
}
