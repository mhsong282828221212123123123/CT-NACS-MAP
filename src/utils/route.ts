import type { Coordinates } from '../types';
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
