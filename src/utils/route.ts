import type {
  ActiveRoute,
  Coordinates,
  NacsStationWithDistance,
  OnRouteRangeAdvice,
  RouteOption,
  RoutePoint,
  RouteSection,
  SafetyMarginPct,
  VehicleChargeState,
} from '../types';
import { calcDistanceKm, isTeslaStation } from './geo';

export const ROUTE_OPTION_LABELS = {
  traoptimal: '추천 경로',
  trafast: '빠른길',
  tracomfort: '편한길',
  traavoidtoll: '무료 우선',
  traavoidcaronly: '자동차전용도로 회피',
} satisfies Record<RouteOption, string>;

/** Follow the road geometry up to a fraction of the routed driving distance. */
export function reachableRoutePath(path: ActiveRoute['path'], fraction: number): ActiveRoute['path'] {
  if (path.length < 2 || !(fraction > 0)) return [];
  if (fraction >= 1) return path;
  const lengths = path.slice(1).map(([lng, lat], i) =>
    calcDistanceKm({ lng: path[i][0], lat: path[i][1] }, { lng, lat }),
  );
  let remaining = lengths.reduce((sum, length) => sum + length, 0) * fraction;
  for (let i = 0; i < lengths.length; i++) {
    const length = lengths[i];
    if (length > 0 && remaining <= length) {
      const [lng, lat] = path[i];
      const [nextLng, nextLat] = path[i + 1];
      const t = remaining / length;
      return [...path.slice(0, i + 1), [lng + (nextLng - lng) * t, lat + (nextLat - lat) * t]];
    }
    remaining -= length;
  }
  return path;
}

/** Convert a point projected onto the route to the distance scale used by the map colors. */
export function routeProgressKmAt(station: Coordinates, index: RouteIndex, distanceKm: number): number | null {
  if (index.totalKm <= 0 || !(distanceKm > 0)) return null;
  const match = measureStationOnRoute(station, index, Infinity);
  return match ? (match.progressKm / index.totalKm) * distanceKm : null;
}

export function routeRangeWarningBand(
  km: number | null,
  advice: OnRouteRangeAdvice | null,
): 'yellow' | 'red' | null {
  if (!advice?.active || km === null || !Number.isFinite(km)) return null;
  if (km > advice.estRangeKm) return 'red';
  return km > advice.reachableKm ? 'yellow' : null;
}

export function waypointRangeWarning(station: Coordinates, route: ActiveRoute, advice: OnRouteRangeAdvice) {
  const index = buildRouteIndex(route.path, undefined, undefined, 0);
  if (!index) return null;
  const km = routeProgressKmAt(station, index, route.summary.distance / 1000);
  const band = routeRangeWarningBand(km, advice);
  if (band === 'red') {
    return { band, message: '현재 배터리 충전 상태로는 이 경유지에 도달하지 못할 것으로 예상됩니다. 먼저 충전하세요.' };
  }
  if (band === 'yellow') {
    return { band, message: '안전마진을 넘어서는 구간입니다. 운전 스타일이나 외부 온도에 따라 이 경유지에 도달하지 못할 수 있습니다.' };
  }
  return null;
}

export const ON_ROUTE_MAX_KM = 0.3;
export const MAX_ROUTE_WAYPOINTS = 3;

export type RouteSide = 'right' | 'left' | 'center';

export interface RouteVertex {
  lat: number;
  lng: number;
  cumKm: number;
  pathIdx: number;
}

export interface RouteIndex {
  vertices: RouteVertex[];
  sections: RouteSection[];
  controlledRanges: [number, number][];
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
 * so station offset, direction side, road section, and progress checks run quickly in the browser.
 */
export function buildRouteIndex(
  path: [number, number][],
  sections?: RouteSection[],
  controlledRanges?: [number, number][],
  minVertexSpacingKm = 0.15,
): RouteIndex | null {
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
      vertices.push({ lat, lng, cumKm: 0, pathIdx: i });
      prevKept = current;
      continue;
    }

    const segKm = calcDistanceKm(prevKept, current);
    if (!isLast && segKm < minVertexSpacingKm) {
      continue;
    }

    cumKm += segKm;
    vertices.push({ lat, lng, cumKm, pathIdx: i });
    prevKept = current;
  }

  if (vertices.length < 2) return null;

  const refLatRad = (((minLat + maxLat) / 2) * Math.PI) / 180;
  return {
    vertices,
    sections: Array.isArray(sections) ? sections : [],
    controlledRanges: Array.isArray(controlledRanges) ? controlledRanges : [],
    totalKm: vertices[vertices.length - 1].cumKm,
    minLat,
    maxLat,
    minLng,
    maxLng,
    refLatRad,
    cosRefLat: Math.cos(refLatRad),
  };
}

function findRoadNameForPathIndex(sections: RouteSection[], pathIdx: number): string | null {
  for (const sec of sections) {
    if (pathIdx >= sec.pointIndex && pathIdx < sec.pointIndex + sec.pointCount) {
      return sec.name || null;
    }
  }
  return null;
}

function isPathIndexInRanges(ranges: [number, number][], pathIdx: number): boolean {
  for (const [start, end] of ranges) {
    if (pathIdx >= start && pathIdx <= end) {
      return true;
    }
  }
  return false;
}

/**
 * Computes minimum perpendicular distance (km), cumulative progress (km),
 * side relative to travel direction ('right' = driving side in KR, 'left' = opposite),
 * normalized unit travel vector, enclosing road section name, and controlled-access flag.
 */
export function measureStationOnRoute(
  station: Coordinates,
  routeIndex: RouteIndex,
  maxCheckKm = 30,
): {
  offsetKm: number;
  progressKm: number;
  side: RouteSide;
  dirX: number;
  dirY: number;
  roadName: string | null;
  onControlledRoad: boolean;
} | null {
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
  let bestAbx = 0;
  let bestAby = 0;
  let bestPathIdx = 0;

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
      bestAbx = abx;
      bestAby = aby;
      bestPathIdx = Math.round(a.pathIdx + t * (b.pathIdx - a.pathIdx));
    }

    ax = bx;
    ay = by;
  }

  const offsetKm = Math.sqrt(bestDistSq);
  const side: RouteSide = offsetKm <= 0.008 ? 'center' : bestCross < 0 ? 'right' : 'left';
  const dirLen = Math.hypot(bestAbx, bestAby);
  const dirX = dirLen > 1e-9 ? bestAbx / dirLen : 0;
  const dirY = dirLen > 1e-9 ? bestAby / dirLen : 0;
  const roadName = findRoadNameForPathIndex(routeIndex.sections, bestPathIdx);
  const onControlledRoad =
    isPathIndexInRanges(routeIndex.controlledRanges, bestPathIdx) ||
    isControlledAccessRoad(roadName);

  return {
    offsetKm,
    progressKm: bestProgressKm,
    side,
    dirX,
    dirY,
    roadName,
    onControlledRoad,
  };
}

export interface RestAreaCheckTarget {
  statId?: string;
  statNm: string;
  addr?: string;
}

const KNOWN_ONE_WAY_HIGHWAY_STATION_IDS = new Set([
  'SC-10830', // 평창휴게소 (인천방향) · 63 Tapgeori-gil
  'SC-11453', // 파주 자유로휴게소 (문산방향) · 2210 Jayu-ro
  'SC-6123', // 고양 행주 자유제일주유소 (서울방향) · 487 Jayu-ro
]);

const BIDIRECTIONAL_SHARED_PLAZA_RE = /행담도|276\s*Seohaean\s*Expressway/i;
const HIGHWAY_REST_AREA_RE =
  /휴게소|졸음쉼터|Rest\s*Area|Service\s*Area|Expressway|고속도로|Jayu-?ro|자유로|Tapgeori-gil/i;

/**
 * Excludes highway rest areas situated on the opposite-direction carriageway
 * (left side in right-hand traffic Korea, or directional stalls on one-sided plazas),
 * while keeping bidirectional shared plazas such as Haengdamdo.
 */
export function isOppositeDirectionRestArea(
  station: string | RestAreaCheckTarget,
  side: RouteSide,
  travelDir?: { dirX: number; dirY: number },
): boolean {
  const target: RestAreaCheckTarget =
    typeof station === 'string' ? { statNm: station } : station;
  const text = `${target.statNm} ${target.addr ?? ''}`;

  // Shared bidirectional plaza accessible from both directions (e.g. Haengdamdo).
  if (target.statId === 'SC-6058' || BIDIRECTIONAL_SHARED_PLAZA_RE.test(text)) {
    return false;
  }

  // One-sided integrated rest areas with separate directional parking lots
  // on East-West expressways: use travel heading (dirX > 0 East, dirX < 0 West).
  if (/덕평|Deokpyeong/i.test(text)) {
    if (/강릉|Gangneung/i.test(text)) {
      return Boolean(travelDir && travelDir.dirX < -0.15);
    }
    if (/인천|Incheon/i.test(text)) {
      return Boolean(travelDir && travelDir.dirX > 0.15);
    }
    return false;
  }

  if (/내린천|Naerincheon/i.test(text)) {
    if (/양양|Yangyang/i.test(text)) {
      return Boolean(travelDir && travelDir.dirX < -0.15);
    }
    if (/서울|Seoul/i.test(text)) {
      return Boolean(travelDir && travelDir.dirX > 0.15);
    }
    return false;
  }

  if (side !== 'left') return false;
  if (target.statId && KNOWN_ONE_WAY_HIGHWAY_STATION_IDS.has(target.statId)) {
    return true;
  }
  return HIGHWAY_REST_AREA_RE.test(text);
}

const CONTROLLED_ACCESS_ROAD_RE =
  /고속도로|고속국도|도시고속|고속화|외곽순환|제\d+순환|내부순환|강남순환|자유로|올림픽대로|강변북로|강북강변|동부간선|서부간선|북부간선|경부간선|분당수서|분당내곡|용인서울|제2경인|제3경인|우면산로/i;

export function isControlledAccessRoad(roadName: string | null | undefined): boolean {
  if (!roadName) return false;
  return CONTROLLED_ACCESS_ROAD_RE.test(roadName);
}

export function isHighwayRestAreaStation(station: string | RestAreaCheckTarget): boolean {
  const target: RestAreaCheckTarget =
    typeof station === 'string' ? { statNm: station } : station;
  const text = `${target.statNm} ${target.addr ?? ''}`;
  if (
    target.statId === 'SC-6058' ||
    (target.statId && KNOWN_ONE_WAY_HIGHWAY_STATION_IDS.has(target.statId))
  ) {
    return true;
  }
  return BIDIRECTIONAL_SHARED_PLAZA_RE.test(text) || HIGHWAY_REST_AREA_RE.test(text);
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

function getKstYear(date: Date = new Date()): number {
  try {
    const formatted = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
    }).format(date);
    const parsed = Number(formatted);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  } catch {
    // Fallback to local year below.
  }
  return date.getFullYear();
}

export function getEvTollDiscountPct(date: Date = new Date()): number {
  const year = getKstYear(date);
  if (year === 2025) return 40;
  if (year === 2026) return 30;
  if (year === 2027) return 20;
  return 0;
}

export interface EvTollFareResult {
  baseFare: number;
  discountedFare: number;
  discountPct: number;
  year: number;
}

/**
 * Applies South Korea's EV highway toll discount schedule (40% in 2025, 30% in 2026,
 * 20% in 2027, 0% from 2028+) with standard 10-won rounding.
 */
export function calculateEvTollFare(
  baseTollFare: number,
  date: Date = new Date(),
): EvTollFareResult {
  const year = getKstYear(date);
  const discountPct = getEvTollDiscountPct(date);
  if (!Number.isFinite(baseTollFare) || baseTollFare <= 0) {
    return { baseFare: 0, discountedFare: 0, discountPct, year };
  }
  const baseFare = Math.round(baseTollFare);
  const discountedFare =
    discountPct > 0
      ? Math.round(((baseFare * (100 - discountPct)) / 100) / 10) * 10
      : baseFare;
  return { baseFare, discountedFare, discountPct, year };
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

  route.waypoints.slice(0, MAX_ROUTE_WAYPOINTS).forEach((wp, idx) => {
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

  route.waypoints.slice(0, MAX_ROUTE_WAYPOINTS).forEach((wp, idx) => {
    const key = idx === 0 ? 'vp' : `vp${idx + 1}`;
    parts.push(`${key}=${wp.lat.toFixed(6)},${wp.lng.toFixed(6)}`);
  });

  parts.push(`ep=${route.goal.lat.toFixed(6)},${route.goal.lng.toFixed(6)}`);
  parts.push('by=car');
  return `kakaomap://route?${parts.join('&')}`;
}

export const TMAP_IOS_WAYPOINT_LIMIT = 2;

function tmapPointPairs(prefix: string, point: RoutePoint, fallback: string): Array<[string, string]> {
  return [
    [`${prefix}name`, point.label || fallback],
    [`${prefix}x`, point.lng.toFixed(6)],
    [`${prefix}y`, point.lat.toFixed(6)],
  ];
}

export function buildTmapIosRouteAppUrl(route: ActiveRoute): string | null {
  if (route.waypoints.length > TMAP_IOS_WAYPOINT_LIMIT) return null;
  const pairs = [
    ...tmapPointPairs('start', route.start, '출발지'),
    ...tmapPointPairs('goal', route.goal, '도착지'),
    ...route.waypoints.flatMap((waypoint, index) =>
      tmapPointPairs(`via${index + 1}`, waypoint, '경유지'),
    ),
  ];
  return `tmap://route?${encodeQueryPairs(pairs)}`;
}

export function buildTmapAndroidRouteAppUrl(route: ActiveRoute): string {
  const pairs = [
    ...tmapPointPairs('start', route.start, '출발지'),
    ...tmapPointPairs('goal', route.goal, '도착지'),
  ];
  if (route.waypoints.length) {
    const viaList = route.waypoints.map((waypoint) => ({
      pkey: '',
      poiId: '',
      navSeq: '',
      poiName: waypoint.label || '경유지',
      navX: waypoint.lng.toFixed(6),
      navY: waypoint.lat.toFixed(6),
      centerX: '',
      centerY: '',
      address: '',
      rpFlag: 0,
    }));
    pairs.push(['vialist', JSON.stringify(viaList)]);
  }
  return `intent://route?${encodeQueryPairs(pairs)}#Intent;scheme=tmap;package=com.skt.tmap.ku;end`;
}

function trimShareLabel(label: string | undefined, fallback: string): string {
  return (label ?? '').trim().slice(0, 60) || fallback;
}

function decodeOnceSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function getNormalizedBaseUrl(): string {
  const rawPathname =
    typeof window !== 'undefined' ? window.location.pathname : '/CT-NACS-MAP/';
  const normalizedPath = rawPathname === '/CT-NACS-MAP' ? '/CT-NACS-MAP/' : rawPathname;
  return typeof window !== 'undefined'
    ? `${window.location.origin}${normalizedPath}`
    : 'https://mhsong282828221212123123123.github.io/CT-NACS-MAP/';
}

export function buildShortMapRouteUrl(id: string): string {
  const url = new URL(getNormalizedBaseUrl());
  url.search = `?r=${encodeURIComponent(id.trim())}`;
  url.hash = '';
  return url.toString();
}

export function buildShareableRouteUrl(route: ActiveRoute, baseHref?: string): string {
  const url = new URL(baseHref || getNormalizedBaseUrl());
  const rs = `${route.start.lat.toFixed(5)},${route.start.lng.toFixed(5)}`;
  const rg = `${route.goal.lat.toFixed(5)},${route.goal.lng.toFixed(5)}`;
  const queryParts = [
    'route=1',
    `rs=${rs}`,
    `rsn=${encodeURIComponent(trimShareLabel(route.start.label, '출발지'))}`,
    `rg=${rg}`,
    `rgn=${encodeURIComponent(trimShareLabel(route.goal.label, '도착지'))}`,
    `ro=${encodeURIComponent(route.option)}`,
  ];

  for (const wp of route.waypoints.slice(0, MAX_ROUTE_WAYPOINTS)) {
    const wpValue = `${wp.lat.toFixed(5)},${wp.lng.toFixed(5)},${(wp.statId || '').trim()},${trimShareLabel(wp.label, '경유지')}`;
    queryParts.push(`rw=${encodeURIComponent(wpValue)}`);
  }

  url.search = `?${queryParts.join('&')}`;
  url.hash = '';
  return url.toString();
}

export interface ParsedSharedRoute {
  start: RoutePoint;
  goal: RoutePoint;
  waypoints: RoutePoint[];
  option: RouteOption;
}

export function parseSharedRouteIdFromSearch(search: string): string | null {
  if (!search) return null;
  const raw = new URLSearchParams(search).get('r')?.trim() ?? '';
  return /^[0-9A-Za-z]{6,24}$/.test(raw) ? raw : null;
}

export function parseSharedRoutePayload(payload: {
  rs?: string | null;
  rsn?: string | null;
  rg?: string | null;
  rgn?: string | null;
  ro?: string | null;
  rw?: string[];
}): ParsedSharedRoute | null {
  const parsePair = (raw: string | null | undefined): Coordinates | null => {
    if (!raw) return null;
    const decoded = decodeOnceSafe(raw);
    const parts = decoded.split(',');
    if (parts.length !== 2) return null;
    const lat = Number(parts[0].trim());
    const lng = Number(parts[1].trim());
    if (!isValidKoreaCoord(lat, lng)) return null;
    return { lat, lng };
  };

  const startCoord = parsePair(payload.rs);
  const goalCoord = parsePair(payload.rg);
  if (!startCoord || !goalCoord) return null;

  const rawOption = payload.ro ?? null;
  const option: RouteOption =
    rawOption === 'tracomfort' || rawOption === 'traavoidcaronly' || rawOption === 'trafast' || rawOption === 'traavoidtoll' || rawOption === 'traoptimal'
      ? rawOption
      : 'traoptimal';

  const waypoints: RoutePoint[] = [];
  for (const rawWpInput of (payload.rw ?? []).slice(0, MAX_ROUTE_WAYPOINTS)) {
    const rawWp = decodeOnceSafe(rawWpInput);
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
      label: decodeOnceSafe(payload.rsn ?? '').trim() || '출발지',
    },
    goal: {
      ...goalCoord,
      label: decodeOnceSafe(payload.rgn ?? '').trim() || '도착지',
    },
    waypoints,
    option,
  };
}

export function parseSharedRouteFromSearch(search: string): ParsedSharedRoute | null {
  if (!search) return null;
  const params = new URLSearchParams(search);
  if (params.get('route') !== '1') return null;
  return parseSharedRoutePayload({
    rs: params.get('rs'),
    rsn: params.get('rsn'),
    rg: params.get('rg'),
    rgn: params.get('rgn'),
    ro: params.get('ro'),
    rw: params.getAll('rw'),
  });
}

export const ON_ROUTE_RECOMMEND_MIN_COUNT = 3;
export const ON_ROUTE_RECOMMEND_MIN_RATIO = 0.2;
export const ON_ROUTE_RECOMMEND_MAX_RATIO = 0.8;

/**
 * Picks a single recommended charging stop along an active route when there are
 * at least 3 on-route chargers, prioritizing mid-route [20%, 80%), Superchargers,
 * and higher stall counts.
 */
export function pickRecommendedOnRouteStation(
  onRouteStations: NacsStationWithDistance[],
  totalRouteKm: number,
): string | null {
  if (
    !Number.isFinite(totalRouteKm) ||
    totalRouteKm <= 0 ||
    onRouteStations.length < ON_ROUTE_RECOMMEND_MIN_COUNT
  ) {
    return null;
  }

  const midCandidates = onRouteStations.filter((st) => {
    if (st.routeProgressKm == null || !Number.isFinite(st.routeProgressKm)) return false;
    const ratio = st.routeProgressKm / totalRouteKm;
    return ratio >= ON_ROUTE_RECOMMEND_MIN_RATIO && ratio < ON_ROUTE_RECOMMEND_MAX_RATIO;
  });

  if (midCandidates.length === 0) return null;

  const superchargers = midCandidates.filter((st) => isTeslaStation(st));
  const pool = superchargers.length > 0 ? superchargers : midCandidates;
  const isScPool = superchargers.length > 0;

  const sorted = [...pool].sort((a, b) => {
    if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
    if (!isScPool && b.availableCount !== a.availableCount) {
      return b.availableCount - a.availableCount;
    }
    const aMidDist = Math.abs((a.routeProgressKm ?? 0) / totalRouteKm - 0.5);
    const bMidDist = Math.abs((b.routeProgressKm ?? 0) / totalRouteKm - 0.5);
    if (Math.abs(aMidDist - bMidDist) > 1e-6) return aMidDist - bMidDist;
    return b.maxOutput - a.maxOutput;
  });

  return sorted[0]?.statId ?? null;
}

export const RANGE_SAFETY_MARGIN_PCT: SafetyMarginPct = 10;
export const SAFETY_MARGIN_OPTIONS: readonly SafetyMarginPct[] = [5, 10, 15, 20];

export function normalizeSafetyMarginPct(value: unknown): SafetyMarginPct {
  const num = Number(value);
  if (num === 5 || num === 10 || num === 15 || num === 20) {
    return num;
  }
  return RANGE_SAFETY_MARGIN_PCT;
}

function arrivalBufferPoints(bufferPct: number): number {
  if (bufferPct < 5 || bufferPct >= 35) return 0;
  if (bufferPct < 15) return 20;
  if (bufferPct < 25) return 15;
  return 5;
}

/**
 * Recommends a reachable on-route charging stop when estimated arrival charge falls
 * below the selected minimum battery percentage.
 */
export function evaluateRangeBasedRecommendation(
  onRouteStations: NacsStationWithDistance[],
  totalRouteKm: number,
  vehicle: VehicleChargeState,
): OnRouteRangeAdvice {
  const estRangeKm = Math.max(0, Math.round(Number(vehicle.estRangeKm) || 0));
  const rawBat = Number(vehicle.batteryLevel) || 0;
  const batteryLevel = rawBat > 0 ? Math.max(1, Math.min(100, rawBat)) : 0;
  const safetyMarginPct = normalizeSafetyMarginPct(vehicle.safetyMarginPct);
  if (
    !vehicle.enabled ||
    !Number.isFinite(estRangeKm) ||
    estRangeKm <= 0 ||
    !Number.isFinite(rawBat) ||
    batteryLevel <= 0 ||
    !Number.isFinite(totalRouteKm) ||
    totalRouteKm <= 0
  ) {
    return {
      active: false,
      needsCharge: false,
      estRangeKm,
      safetyMarginPct,
      reachableKm: 0,
      routeKm: Number.isFinite(totalRouteKm) ? Math.round(totalRouteKm) : 0,
      arrivalRangeKm: 0,
      arrivalSocPct: 0,
      recommendedStationId: null,
      recommendedStationName: null,
      arrivalAtRecommendedKm: null,
      arrivalAtRecommendedSocPct: null,
      unreachableWarning: false,
    };
  }

  const routeKm = Math.round(totalRouteKm);
  const fullRangeKm = estRangeKm / (batteryLevel / 100);
  const reachableKm = Math.max(0, estRangeKm - fullRangeKm * (safetyMarginPct / 100));
  const arrivalRangeKm = Math.round(estRangeKm - totalRouteKm);
  const arrivalSocPct = Math.round(((estRangeKm - totalRouteKm) / fullRangeKm) * 100);
  const needsCharge = totalRouteKm > reachableKm;

  if (!needsCharge) {
    return {
      active: true,
      needsCharge: false,
      estRangeKm,
      safetyMarginPct,
      reachableKm,
      routeKm,
      arrivalRangeKm,
      arrivalSocPct,
      recommendedStationId: null,
      recommendedStationName: null,
      arrivalAtRecommendedKm: null,
      arrivalAtRecommendedSocPct: null,
      unreachableWarning: false,
    };
  }

  const reachable = onRouteStations
    .flatMap((station) => {
      const progressKm = station.routeProgressKm;
      return progressKm != null && progressKm > 0 && progressKm <= reachableKm
        ? [{ station, progressKm }]
        : [];
    })
    .sort((a, b) => b.progressKm - a.progressKm || a.station.statId.localeCompare(b.station.statId));

  if (reachable.length === 0) {
    return {
      active: true,
      needsCharge: true,
      estRangeKm,
      safetyMarginPct,
      reachableKm,
      routeKm,
      arrivalRangeKm,
      arrivalSocPct,
      recommendedStationId: null,
      recommendedStationName: null,
      arrivalAtRecommendedKm: null,
      arrivalAtRecommendedSocPct: null,
      unreachableWarning: true,
    };
  }

  const multipleChargers = reachable.filter(({ station }) => station.totalCount >= 2);
  const candidates = multipleChargers.length > 0 ? multipleChargers : reachable;
  const withArrivalBuffer = candidates.map((candidate) => ({
    ...candidate,
    arrivalBufferPct: ((reachableKm - candidate.progressKm) / fullRangeKm) * 100,
  }));
  const withExtraBuffer = withArrivalBuffer.filter(({ arrivalBufferPct }) => arrivalBufferPct >= 5);
  const shortlist = withExtraBuffer.length > 0 ? withExtraBuffer : withArrivalBuffer;

  const ranked = shortlist.map((candidate, index) => ({
    ...candidate,
    score: (isTeslaStation(candidate.station) ? 10 : 0)
      + Math.min(candidate.station.totalCount, 6) * 5
      + (index === 0 ? 30 : index === 1 ? 20 : 0)
      + arrivalBufferPoints(candidate.arrivalBufferPct),
  }));
  ranked.sort((a, b) => b.score - a.score || b.progressKm - a.progressKm);
  const best = ranked[0];
  const arrivalAtRecommendedKm = estRangeKm - best.progressKm;
  const arrivalAtRecommendedSocPct = Math.max(
    0,
    Math.round((arrivalAtRecommendedKm / fullRangeKm) * 100),
  );

  return {
    active: true,
    needsCharge: true,
    estRangeKm,
    safetyMarginPct,
    reachableKm,
    routeKm,
    arrivalRangeKm,
    arrivalSocPct,
    recommendedStationId: best.station.statId,
    recommendedStationName: best.station.statNm,
    arrivalAtRecommendedKm: Math.round(arrivalAtRecommendedKm),
    arrivalAtRecommendedSocPct,
    unreachableWarning: false,
  };
}
