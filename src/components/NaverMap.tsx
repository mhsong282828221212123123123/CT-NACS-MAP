import { hasAddedCharger, isRecent } from '../utils/newBadges';
import { arrangeStationBadges } from '../utils/markerLayout';
import { Presence } from './Presence';
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ExternalLink, MapPin } from 'lucide-react';
import type {
  ActiveRoute,
  Coordinates,
  MapPickTarget,
  NaverMapInstance,
  NaverMarkerInstance,
  NaverPolylineInstance,
  NacsStationWithDistance,
  RouteOption,
  RoutePoint,
  RouteRecommendation,
} from '../types';
import { reachableRoutePath, ROUTE_OPTION_LABELS } from '../utils/route';
import teslaLogo from '../assets/tesla.png?no-inline';
import { hasAvailabilityCount, isTeslaStation } from '../utils/geo';

interface NaverMapProps {
  stations: NacsStationWithDistance[];
  selectedStation: NacsStationWithDistance | null;
  userLocation: Coordinates | null;
  centerTarget: { coords: Coordinates; zoom?: number; seq: number };
  isVisible?: boolean;
  darkMode?: boolean;
  onSelectStation: (station: NacsStationWithDistance) => void;
  onMapClick?: () => void;
  estimatedZeroKm: number | null;
  reachableKm: number | null;
  activeRoute?: ActiveRoute | null;
  onSelectRouteOption?: (option: RouteOption) => void;
  routeStart?: RoutePoint | null;
  routeGoal?: RoutePoint | null;
  routeWaypoints?: RoutePoint[];
  recommendedStations?: RouteRecommendation[];
  recommendedOnRouteStationId?: string | null;
  contextPin?: Coordinates | null;
  pickTarget?: MapPickTarget;
  onMapPick?: (coords: Coordinates) => void;
  onMapContextSelect?: (payload: { coords: Coordinates; offset?: { x: number; y: number } }) => void;
  onAcceptRecommendation?: (rec: RouteRecommendation) => void;
}

type SdkStatus = 'missing_key' | 'loading' | 'ready' | 'auth_error' | 'load_error';

let sdkPromise: Promise<void> | null = null;

function loadNaverMapsScript(clientId: string): Promise<void> {
  if (window.naver?.maps) {
    return Promise.resolve();
  }
  if (sdkPromise) {
    return sdkPromise;
  }

  sdkPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[data-naver-maps-sdk="true"]',
    );
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Script load error')), {
        once: true,
      });
      return;
    }

    const script = document.createElement('script');
    script.type = 'text/javascript';
    script.async = true;
    script.dataset.naverMapsSdk = 'true';
    script.src = `https://oapi.map.naver.com/openapi/v3/maps.js?ncpKeyId=${encodeURIComponent(clientId)}`;
    script.onload = () => resolve();
    script.onerror = () => {
      sdkPromise = null;
      reject(new Error('네이버 지도 SDK 스크립트를 불러오지 못했습니다.'));
    };
    document.head.appendChild(script);
  });

  return sdkPromise;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const TESLA_MARKER_LOGO = `<img src="${teslaLogo}" width="20" height="20" alt="" draggable="false" />`;
const TESLA_MARKER_SIZE = 32;
// 국내 5km 축척부터는 로고와 수량을 숨기고 원과 NEW 표시만 유지한다.
const TESLA_CIRCLE_MAX_ZOOM = 11;

const MAP_PICK_BADGE_HTML = '<span class="onroute-pick-badge map-pick-label">추천</span>';

function badgeWithLeader(content: string, id: string, priority: number, x: number, y: number) {
  return `<div data-station-badge="${escapeHtml(id)}" data-priority="${priority}">
    ${content}<span hidden aria-hidden="true" style="left:${x}px;top:${y}px"></span></div>`;
}

function mapNewBadge(station: NacsStationWithDistance) {
  const site = isRecent(station.firstSeenAt);
  const added = hasAddedCharger(station);
  const siteBadge = site ? '<span class="new-badge" title="신규 충전소">NEW</span>' : '';
  const addedBadge = added ? '<span class="new-badge added">추가증설</span>' : '';
  return site || added ? `<span class="map-new">${siteBadge}${addedBadge}</span>` : '';
}

function createDotMarkerHtml(
  station: NacsStationWithDistance,
  isRecommendedPick: boolean,
  newBadge: string,
): string {
  const isTesla = isTeslaStation(station);
  const badge = isRecommendedPick ? MAP_PICK_BADGE_HTML : '';
  if (isTesla) {
    return `
      <div style="
        position:relative;
        width:10px;
        height:10px;
        border-radius:9999px;
        background:#E31937;
        border:1.5px solid #ffffff;
        box-shadow:0 1px 4px rgba(227,25,55,0.45);
        cursor:pointer;
      " title="${escapeHtml(station.statNm)}">${newBadge}${badge}</div>
    `;
  }

  const bg = station.availableCount > 0 ? '#059669' : '#64748b';
  return `
    <div style="
      position:relative;
      width:9px;
      height:9px;
      border-radius:9999px;
      background:${bg};
      border:1.5px solid #ffffff;
      box-shadow:0 1px 4px rgba(15,23,42,0.3);
      cursor:pointer;
    " title="${escapeHtml(station.statNm)}">${newBadge}${badge}</div>
  `;
}

function createCompactMarkerHtml(
  station: NacsStationWithDistance,
  isRecommendedPick: boolean,
  newBadge: string,
): string {
  const badge = isRecommendedPick ? MAP_PICK_BADGE_HTML : '';
  const bg = isTeslaStation(station) ? '#E31937' : station.availableCount > 0 ? '#059669' : '#64748b';
  return `
    <div style="
      position:relative;
      width:14px;
      height:14px;
      border-radius:9999px;
      background:${bg};
      border:2px solid #ffffff;
      box-shadow:0 2px 6px rgba(15,23,42,0.3);
      cursor:pointer;
    " title="${escapeHtml(station.statNm)}">${newBadge}${badge}</div>
  `;
}

function createStationMarkerHtml(
  station: NacsStationWithDistance,
  isSelected: boolean,
  isRecommendedPick: boolean,
  newBadge: string,
): string {
  const hasLive = hasAvailabilityCount(station);
  const hasAvail = hasLive && station.availableCount > 0;
  const isTesla = isTeslaStation(station);
  const badge = isRecommendedPick ? MAP_PICK_BADGE_HTML : '';

  if (isTesla) {
    const badgeText = hasLive
      ? `${station.availableCount}/${station.totalCount}`
      : `${station.totalCount}기`;
    const redBg = isSelected ? '#7f1d1d' : !hasLive || hasAvail ? '#E31937' : '#9f1239';
    const emblemBg = isSelected ? '#991b1b' : '#E31937';
    const border = isSelected ? '#fecaca' : '#ffffff';

    return `
      <div style="
        position:relative;
        display:inline-flex;
        flex-direction:column;
        align-items:center;
        width:max-content;
        transform:translateX(-50%) ${isSelected ? 'scale(1.12)' : 'scale(1)'};
        transition:transform 0.15s ease;
        cursor:pointer;
      " title="${escapeHtml(station.statNm)}">
        <div style="
          width:${TESLA_MARKER_SIZE}px;
          height:${TESLA_MARKER_SIZE}px;
          border-radius:9999px;
          background:${emblemBg};
          border:2px solid ${border};
          display:flex;
          align-items:center;
          justify-content:center;
          box-shadow:0 3px 8px rgba(227,25,55,0.45);
          margin-bottom:-4px;
          position:relative;
          z-index:2;
        ">${TESLA_MARKER_LOGO}${newBadge}</div>
        <div style="
          display:inline-flex;
          align-items:center;
          padding:4px 9px;
          border-radius:9999px;
          background:${redBg};
          color:#ffffff;
          border:2px solid ${border};
          box-shadow:0 4px 12px rgba(227,25,55,0.35);
          font-family:'Pretendard',sans-serif;
          font-size:12px;
          font-weight:700;
          line-height:1;
          white-space:nowrap;
        ">
          ${badgeText}
        </div>${badge}
      </div>
    `;
  }

  const badgeText = `${station.availableCount}/${station.totalCount}`;
  const bg = isSelected ? '#0f172a' : hasAvail ? '#059669' : '#64748b';
  const border = isSelected ? '#38bdf8' : '#ffffff';
  const label = station.hasPureNacs && !station.hasComboNacs ? 'NACS' : 'NACS+';

  return `
    <div style="
      position:relative;
      display:inline-flex;
      align-items:center;
      gap:4px;
      padding:4px 8px;
      border-radius:9999px;
      background:${bg};
      color:#ffffff;
      border:2px solid ${border};
      box-shadow:0 4px 12px rgba(15,23,42,0.28);
      font-family:'Pretendard',sans-serif;
      font-size:12px;
      font-weight:700;
      line-height:1;
      white-space:nowrap;
      transform:${isSelected ? 'scale(1.12)' : 'scale(1)'};
      transition:transform 0.15s ease;
      cursor:pointer;
    " title="${escapeHtml(station.statNm)}">
      ${newBadge}<span style="font-size:10px;opacity:0.9;">${label}</span>
      <span>${badgeText}</span>${badge}
    </div>
  `;
}

function createRoutePinHtml(label: string, bg: string): string {
  return `
    <div style="
      display:inline-flex;
      flex-direction:column;
      align-items:center;
      pointer-events:auto;
    ">
      <div style="
        padding:4px 9px;
        border-radius:9999px;
        background:${bg};
        color:#ffffff;
        border:2px solid #ffffff;
        box-shadow:0 4px 12px rgba(15,23,42,0.35);
        font-family:'Pretendard',sans-serif;
        font-size:12px;
        font-weight:800;
        line-height:1.1;
        white-space:nowrap;
      ">${escapeHtml(label)}</div>
      <div style="
        width:0;
        height:0;
        border-left:5px solid transparent;
        border-right:5px solid transparent;
        border-top:6px solid ${bg};
        margin-top:-1px;
      "></div>
    </div>
  `;
}

export function NaverMap({
  stations,
  selectedStation,
  userLocation,
  centerTarget,
  isVisible = true,
  darkMode = false,
  onSelectStation,
  onMapClick,
  estimatedZeroKm,
  reachableKm,
  activeRoute = null,
  onSelectRouteOption,
  routeStart = null,
  routeGoal = null,
  routeWaypoints = [],
  recommendedStations = [],
  recommendedOnRouteStationId = null,
  contextPin = null,
  pickTarget = null,
  onMapPick,
  onMapContextSelect,
  onAcceptRecommendation,
}: NaverMapProps) {
  const android = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
  const clientId = (import.meta.env.VITE_NAVER_MAP_CLIENT_ID ?? '').trim();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<NaverMapInstance | null>(null);
  const scheduleLayoutRef = useRef<(() => void) | null>(null);
  const stationMarkersRef = useRef<NaverMarkerInstance[]>([]);
  const userMarkerRef = useRef<NaverMarkerInstance | null>(null);
  const selectRouteOptionRef = useRef(onSelectRouteOption);
  selectRouteOptionRef.current = onSelectRouteOption;
  const routePolylinesRef = useRef<NaverPolylineInstance[]>([]);
  const routeMarkersRef = useRef<NaverMarkerInstance[]>([]);
  const recMarkersRef = useRef<NaverMarkerInstance[]>([]);
  const contextMarkerRef = useRef<NaverMarkerInstance | null>(null);
  const lastFittedRouteRef = useRef<ActiveRoute | null>(null);
  const onSelectRef = useRef(onSelectStation);
  onSelectRef.current = onSelectStation;
  const onMapClickRef = useRef(onMapClick);
  onMapClickRef.current = onMapClick;
  const pickTargetRef = useRef<MapPickTarget>(pickTarget);
  pickTargetRef.current = pickTarget;
  const onMapPickRef = useRef(onMapPick);
  onMapPickRef.current = onMapPick;
  const onMapContextSelectRef = useRef(onMapContextSelect);
  onMapContextSelectRef.current = onMapContextSelect;
  const onAcceptRecommendationRef = useRef(onAcceptRecommendation);
  onAcceptRecommendationRef.current = onAcceptRecommendation;
  const lastMarkerClickAtRef = useRef<number>(0);
  const lastContextActionAtRef = useRef<number>(0);

  const [sdkStatus, setSdkStatus] = useState<SdkStatus>(
    clientId ? 'loading' : 'missing_key',
  );
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 820 : false,
  );
  const [mapZoom, setMapZoom] = useState<number>(() => Math.round(centerTarget.zoom ?? 12));

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 820px)');
    const handleChange = () => setIsCompactViewport(mq.matches);
    handleChange();

    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', handleChange);
      return () => mq.removeEventListener('change', handleChange);
    }
    mq.addListener(handleChange);
    return () => mq.removeListener(handleChange);
  }, []);

  useEffect(() => {
    if (!clientId) {
      setSdkStatus('missing_key');
      return;
    }

    let cancelled = false;
    window.navermap_authFailure = () => {
      if (!cancelled) {
        setSdkStatus('auth_error');
      }
    };

    loadNaverMapsScript(clientId)
      .then(() => {
        if (!cancelled && window.naver?.maps) {
          setSdkStatus((prev) => (prev === 'auth_error' ? 'auth_error' : 'ready'));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSdkStatus('load_error');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [clientId]);

  useEffect(() => {
    if (sdkStatus !== 'ready' || !containerRef.current || !window.naver?.maps || mapRef.current) {
      return;
    }

    const { maps } = window.naver;
    const initialCenter = new maps.LatLng(centerTarget.coords.lat, centerTarget.coords.lng);

    const map = new maps.Map(containerRef.current, {
      center: initialCenter,
      zoom: centerTarget.zoom ?? 12,
      minZoom: 6,
      maxZoom: 19,
      zoomControl: true,
      zoomControlOptions: {
        position: maps.Position?.TOP_RIGHT,
      },
      mapDataControl: false,
      scaleControl: true,
    });
    mapRef.current = map;

    const syncZoom = () => {
      const currentZoom = map.getZoom?.();
      if (typeof currentZoom === 'number' && Number.isFinite(currentZoom)) {
        const rounded = Math.round(currentZoom);
        setMapZoom((prev) => (prev === rounded ? prev : rounded));
      }
    };

    syncZoom();
    maps.Event.addListener(map, 'zoom_changed', syncZoom);
    maps.Event.addListener(map, 'idle', () => {
      syncZoom();
      scheduleLayoutRef.current?.();
    });
    maps.Event.addListener(map, 'click', (e) => {
      if (Date.now() - lastMarkerClickAtRef.current < 250) return;
      if (Date.now() - lastContextActionAtRef.current < 400) return;
      if (pickTargetRef.current && e?.coord) {
        onMapPickRef.current?.({
          lat: e.coord.lat(),
          lng: e.coord.lng(),
        });
        return;
      }
      onMapClickRef.current?.();
    });

    const handleContextEvent = (e?: {
      coord?: { lat: () => number; lng: () => number };
      offset?: { x: number; y: number };
      domEvent?: { preventDefault?: () => void };
      pointerEvent?: { preventDefault?: () => void };
    }) => {
      if (!onMapContextSelectRef.current || !e?.coord) return;
      const now = Date.now();
      if (now - lastMarkerClickAtRef.current < 250) return;
      if (now - lastContextActionAtRef.current < 350) return;
      lastContextActionAtRef.current = now;
      e.domEvent?.preventDefault?.();
      e.pointerEvent?.preventDefault?.();
      onMapContextSelectRef.current?.({
        coords: {
          lat: e.coord.lat(),
          lng: e.coord.lng(),
        },
        offset: e.offset ? { x: e.offset.x, y: e.offset.y } : undefined,
      });
    };

    maps.Event.addListener(map, 'rightclick', handleContextEvent);
    if (!android) {
      maps.Event.addListener(map, 'longtap', handleContextEvent);
    }
  }, [sdkStatus, centerTarget, android]);

  useEffect(() => {
    const container = containerRef.current;
    const map = mapRef.current;
    const maps = window.naver?.maps;
    if (sdkStatus !== 'ready' || !isVisible || !container || !map || !maps ||
        !android) return;

    let press: { touch: Touch; handled: boolean; timer: number } | null = null;
    const cancelPress = () => {
      if (press) window.clearTimeout(press.timer);
      press = null;
    };

    const openContextMenu = () => {
      const select = onMapContextSelectRef.current;
      if (!press || press.handled || !select) return;
      const rect = container.getBoundingClientRect();
      const { clientX, clientY } = press.touch;
      const offset = new maps.Point(clientX - rect.left, clientY - rect.top);
      const coord = map.getProjection?.().fromOffsetToCoord(offset);
      if (!coord) return;

      press.handled = true;
      const now = Date.now();
      if (now - lastContextActionAtRef.current < 350) return;
      lastContextActionAtRef.current = now;
      select({ coords: { lat: coord.lat(), lng: coord.lng() }, offset });
    };

    const startPress = (event: TouchEvent) => {
      cancelPress();
      if (event.touches.length !== 1 || !onMapContextSelectRef.current ||
          (event.target instanceof Element && event.target.closest('a, button, input, [role="button"]'))) {
        return;
      }
      press = {
        touch: event.touches[0],
        handled: false,
        timer: window.setTimeout(openContextMenu, 500),
      };
    };

    const movePress = (event: TouchEvent) => {
      if (!press || press.handled) return;
      const touch = event.touches[0];
      if (event.touches.length !== 1 || touch.identifier !== press.touch.identifier ||
          Math.hypot(touch.clientX - press.touch.clientX, touch.clientY - press.touch.clientY) > 10) {
        cancelPress();
      }
    };

    const handleTouchContextMenu = (event: MouseEvent) => {
      if (!press) return;
      event.preventDefault();
      openContextMenu();
      if (press.handled) lastContextActionAtRef.current = Date.now();
    };

    const endPress = (event: TouchEvent) => {
      if (press?.handled) {
        lastContextActionAtRef.current = Date.now();
        if (event.cancelable) event.preventDefault();
      }
      cancelPress();
    };

    container.addEventListener('touchstart', startPress, { capture: true, passive: true });
    container.addEventListener('touchmove', movePress, { capture: true, passive: true });
    container.addEventListener('touchend', endPress, { capture: true, passive: false });
    container.addEventListener('touchcancel', cancelPress, true);
    container.addEventListener('contextmenu', handleTouchContextMenu, true);
    return () => {
      cancelPress();
      container.removeEventListener('touchstart', startPress, true);
      container.removeEventListener('touchmove', movePress, true);
      container.removeEventListener('touchend', endPress, true);
      container.removeEventListener('touchcancel', cancelPress, true);
      container.removeEventListener('contextmenu', handleTouchContextMenu, true);
    };
  }, [sdkStatus, isVisible, android]);

  useEffect(() => {
    if (sdkStatus !== 'ready' || !mapRef.current) return;
    const panes = mapRef.current.getPanes?.();
    const tilePane =
      panes?.tileLayer ??
      (panes?.mapPane &&
      (!panes.overlayLayer || !panes.mapPane.contains(panes.overlayLayer))
        ? panes.mapPane
        : null);
    if (tilePane) {
      tilePane.setAttribute('data-nacs-tile-pane', 'true');
    }
  }, [sdkStatus, darkMode]);

  useEffect(() => {
    if (sdkStatus !== 'ready' || !mapRef.current || !window.naver?.maps || !isVisible) return;
    const { maps } = window.naver;
    const rafId = window.requestAnimationFrame(() => {
      if (mapRef.current) {
        maps.Event.trigger?.(mapRef.current, 'resize');
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [sdkStatus, isVisible]);

  useEffect(() => {
    if (sdkStatus !== 'ready' || !mapRef.current || !window.naver?.maps) return;
    if (centerTarget.seq === 0) return;

    const { maps } = window.naver;
    const rafId = window.requestAnimationFrame(() => {
      const map = mapRef.current;
      if (!map) return;
      maps.Event.trigger?.(map, 'resize');
      const latLng = new maps.LatLng(centerTarget.coords.lat, centerTarget.coords.lng);
      if (centerTarget.zoom !== undefined) {
        if (typeof map.morph === 'function') {
          map.morph(latLng, centerTarget.zoom, { duration: 350 });
        } else {
          map.setCenter(latLng);
          map.setZoom(centerTarget.zoom, false);
        }
      } else {
        map.panTo(latLng, { duration: 350 });
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [sdkStatus, centerTarget]);

  useEffect(() => {
    if (sdkStatus !== 'ready' || !mapRef.current || !window.naver?.maps) return;
    const { maps } = window.naver;

    if (userMarkerRef.current) {
      userMarkerRef.current.setMap(null);
      userMarkerRef.current = null;
    }

    if (!userLocation) return;

    userMarkerRef.current = new maps.Marker({
      position: new maps.LatLng(userLocation.lat, userLocation.lng),
      map: mapRef.current,
      zIndex: 200,
      title: '내 위치',
      icon: {
        content: `
          <div style="
            width:18px;
            height:18px;
            border-radius:9999px;
            background:#2563eb;
            border:3px solid #ffffff;
            box-shadow:0 0 0 6px rgba(37,99,235,0.24), 0 2px 6px rgba(15,23,42,0.35);
          "></div>
        `,
        anchor: new maps.Point(9, 9),
      },
    });
  }, [sdkStatus, userLocation]);

  const hasActiveRoute = Boolean(activeRoute);
  // 네이버 지도 국내 축척 3km~1km
  const spread = mapZoom === 12 || mapZoom === 13;

  useEffect(() => {
    if (sdkStatus !== 'ready' || !mapRef.current || !window.naver?.maps) return;
    const { maps } = window.naver;
    const map = mapRef.current;

    for (const marker of stationMarkersRef.current) {
      maps.Event.clearInstanceListeners(marker);
      marker.setMap(null);
    }
    stationMarkersRef.current = [];

    const selectedId = selectedStation?.statId ?? null;
    const zoomShift = hasActiveRoute ? 2 : 0;
    const dotMaxZoom = (isCompactViewport ? 9 : 8) - zoomShift;
    const compactMaxZoom = 11 - zoomShift;

    const nextMarkers = stations.map((station) => {
      const isSelected = station.statId === selectedId;
      const isRecommendedPick = Boolean(
        recommendedOnRouteStationId && station.statId === recommendedOnRouteStationId,
      );
      const isTesla = isTeslaStation(station);

      let content: string;
      let anchor: unknown;

      const newBadge = mapNewBadge(station);
      const circleOnly = isTesla && mapZoom <= TESLA_CIRCLE_MAX_ZOOM;
      if (!circleOnly && (isSelected || mapZoom > compactMaxZoom)) {
        content = createStationMarkerHtml(station, isSelected, isRecommendedPick, newBadge);
        const x = isTesla ? 0 : 34;
        const y = isTesla ? TESLA_MARKER_SIZE + 12 : 14;
        if (spread) {
          const priority = isSelected ? 2 : isRecommendedPick ? 1 : 0;
          content = badgeWithLeader(content, station.statId, priority, x, y);
        }
        anchor = new maps.Point(x, y);
      } else if (mapZoom <= dotMaxZoom) {
        content = createDotMarkerHtml(station, !circleOnly && isRecommendedPick, newBadge);
        anchor = new maps.Point(5, 5);
      } else {
        content = createCompactMarkerHtml(station, !circleOnly && isRecommendedPick, newBadge);
        anchor = new maps.Point(7, 7);
      }

      const marker = new maps.Marker({
        position: new maps.LatLng(station.lat, station.lng),
        map,
        title: station.statNm,
        zIndex: isSelected
          ? 175
          : isRecommendedPick
            ? 165
            : newBadge
              ? 150
              : isTesla
                ? 120
                : station.availableCount > 0
                  ? 100
                  : 50,
        icon: {
          content,
          anchor,
        },
      });

      maps.Event.addListener(marker, 'click', () => {
        lastMarkerClickAtRef.current = Date.now();
        onSelectRef.current(station);
      });

      return marker;
    });

    stationMarkersRef.current = nextMarkers;
    const container = containerRef.current;
    if (!spread || !container || !isVisible) return;
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => arrangeStationBadges(container));
    };
    scheduleLayoutRef.current = schedule;
    const observer = new ResizeObserver(schedule);
    observer.observe(container);
    schedule();
    return () => {
      scheduleLayoutRef.current = null;
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [sdkStatus, isVisible, stations, selectedStation, recommendedOnRouteStationId, mapZoom, isCompactViewport, hasActiveRoute]);

  useEffect(() => {
    if (sdkStatus !== 'ready' || !mapRef.current || !window.naver?.maps) return;
    const { maps } = window.naver;
    const map = mapRef.current;

    for (const line of routePolylinesRef.current) {
      line.setMap(null);
    }
    routePolylinesRef.current = [];

    if (!activeRoute || activeRoute.path.length < 2) {
      lastFittedRouteRef.current = null;
      return;
    }

    const latLngPath = activeRoute.path.map(([lng, lat]) => new maps.LatLng(lat, lng));
    const outline = new maps.Polyline({
      map,
      path: latLngPath,
      strokeColor: darkMode ? '#0f172a' : '#ffffff',
      strokeWeight: 9,
      strokeOpacity: 0.9,
      strokeLineCap: 'round',
      strokeLineJoin: 'round',
      zIndex: 40,
    });
    const showReach = estimatedZeroKm !== null && reachableKm !== null && activeRoute.summary.distance > 0;
    const innerLine = new maps.Polyline({
      map,
      path: latLngPath,
      strokeColor: showReach ? '#dc2626' : darkMode ? '#38bdf8' : '#2563eb',
      strokeWeight: 5.5,
      strokeOpacity: 0.95,
      strokeLineCap: 'round',
      strokeLineJoin: 'round',
      zIndex: 41,
    });
    const alternativeOption = activeRoute.option === 'tracomfort' ? 'traoptimal' : 'tracomfort';
    const variants = activeRoute.alternatives?.filter(({ option }) => option === alternativeOption) ?? [];
    const alternatives = variants.map(({ path, option }) => {
      const line = new maps.Polyline({
        map,
        path: path.map(([lng, lat]) => new maps.LatLng(lat, lng)),
        strokeColor: darkMode ? '#9ca3af' : '#788390',
        strokeWeight: 5,
        strokeOpacity: 0.8,
        strokeLineCap: 'round',
        strokeLineJoin: 'round',
        zIndex: 35,
        clickable: true,
      });
      maps.Event.addListener(line, 'click', () => selectRouteOptionRef.current?.(option));
      return line;
    });

    const [labelLng, labelLat] = reachableRoutePath(activeRoute.path, 0.5).at(-1)!;
    const title = ROUTE_OPTION_LABELS[activeRoute.option];
    const label = document.createElement('span');
    label.className = 'route-map-label';
    label.textContent = activeRoute.option === 'traavoidtoll' && activeRoute.summary.tollFare === 0
      ? '무료'
      : title;
    const activeLabel = new maps.Marker({
      map,
      position: new maps.LatLng(labelLat, labelLng),
      clickable: false,
      zIndex: 100,
      icon: {
        content: label,
        anchor: new maps.Point(-5, 24),
      },
    });
    routePolylinesRef.current = [...alternatives, outline, innerLine];

    if (showReach) {
      const bands = [
        { km: estimatedZeroKm, color: '#facc15', zIndex: 42 },
        { km: reachableKm, color: darkMode ? '#34d399' : '#00805d', zIndex: 43 },
      ];
      for (const band of bands) {
        const prefix = reachableRoutePath(activeRoute.path, band.km * 1000 / activeRoute.summary.distance);
        if (prefix.length < 2) continue;
        routePolylinesRef.current.push(new maps.Polyline({
          map,
          path: prefix.map(([lng, lat]) => new maps.LatLng(lat, lng)),
          strokeColor: band.color,
          strokeWeight: 6,
          strokeOpacity: 1,
          strokeLineCap: 'round',
          strokeLineJoin: 'round',
          zIndex: band.zIndex,
        }));
      }
    }

    const fitted = lastFittedRouteRef.current;
    if ((!fitted || fitted.start !== activeRoute.start || fitted.goal !== activeRoute.goal || fitted.waypoints !== activeRoute.waypoints)
      && typeof map.fitBounds === 'function') {
      lastFittedRouteRef.current = activeRoute;
      if (typeof maps.LatLngBounds === 'function') {
        let minLat = Infinity;
        let maxLat = -Infinity;
        let minLng = Infinity;
        let maxLng = -Infinity;
        for (const route of [activeRoute, ...variants]) {
          for (const [lng, lat] of route.path) {
            if (lat < minLat) minLat = lat;
            if (lat > maxLat) maxLat = lat;
            if (lng < minLng) minLng = lng;
            if (lng > maxLng) maxLng = lng;
          }
        }
        if (Number.isFinite(minLat) && Number.isFinite(maxLat)) {
          const bounds = new maps.LatLngBounds(
            new maps.LatLng(minLat, minLng),
            new maps.LatLng(maxLat, maxLng),
          );
          map.fitBounds(bounds, { top: 90, right: 40, bottom: 70, left: 40 });
        }
      }
    }

    return () => {
      for (const line of alternatives) maps.Event.clearInstanceListeners(line);
      activeLabel.setMap(null);
      for (const line of routePolylinesRef.current) {
        line.setMap(null);
      }
      routePolylinesRef.current = [];
    };
  }, [sdkStatus, activeRoute, darkMode, reachableKm, estimatedZeroKm]);

  useEffect(() => {
    if (sdkStatus !== 'ready' || !mapRef.current || !window.naver?.maps) return;
    const { maps } = window.naver;
    const map = mapRef.current;

    for (const marker of routeMarkersRef.current) {
      marker.setMap(null);
    }
    routeMarkersRef.current = [];

    const nextMarkers: NaverMarkerInstance[] = [];

    if (routeStart) {
      nextMarkers.push(
        new maps.Marker({
          position: new maps.LatLng(routeStart.lat, routeStart.lng),
          map,
          title: `출발: ${routeStart.label}`,
          zIndex: 185,
          icon: {
            content: createRoutePinHtml('출발', '#16a34a'),
            anchor: new maps.Point(24, 30),
          },
        }),
      );
    }

    routeWaypoints.forEach((wp, idx) => {
      nextMarkers.push(
        new maps.Marker({
          position: new maps.LatLng(wp.lat, wp.lng),
          map,
          title: `경유${idx + 1}: ${wp.label}`,
          zIndex: 182,
          icon: {
            content: createRoutePinHtml(`경유${idx + 1}`, '#4f46e5'),
            anchor: new maps.Point(28, 30),
          },
        }),
      );
    });

    if (routeGoal) {
      nextMarkers.push(
        new maps.Marker({
          position: new maps.LatLng(routeGoal.lat, routeGoal.lng),
          map,
          title: `도착: ${routeGoal.label}`,
          zIndex: 190,
          icon: {
            content: createRoutePinHtml('도착', '#dc2626'),
            anchor: new maps.Point(24, 30),
          },
        }),
      );
    }

    routeMarkersRef.current = nextMarkers;
    return () => {
      for (const marker of routeMarkersRef.current) {
        marker.setMap(null);
      }
      routeMarkersRef.current = [];
    };
  }, [sdkStatus, routeStart, routeGoal, routeWaypoints]);

  useEffect(() => {
    if (sdkStatus !== 'ready' || !mapRef.current || !window.naver?.maps) return;
    const { maps } = window.naver;
    const map = mapRef.current;

    for (const marker of recMarkersRef.current) {
      maps.Event.clearInstanceListeners(marker);
      marker.setMap(null);
    }
    recMarkersRef.current = [];

    scheduleLayoutRef.current?.();
    if (!recommendedStations.length) return;

    const nextMarkers = recommendedStations.map((rec, idx) => {
      const pin = createRoutePinHtml(`추천${idx + 1}`, '#ea580c');
      const marker = new maps.Marker({
        position: new maps.LatLng(rec.station.lat, rec.station.lng),
        map,
        title: `추천 ${idx + 1}: ${rec.station.statNm}`,
        zIndex: 180,
        icon: {
          content: spread ? badgeWithLeader(pin, rec.station.statId, 1, 28, 30) : pin,
          anchor: new maps.Point(28, 30),
        },
      });
      maps.Event.addListener(marker, 'click', () => {
        lastMarkerClickAtRef.current = Date.now();
        onAcceptRecommendationRef.current?.(rec);
      });
      return marker;
    });

    recMarkersRef.current = nextMarkers;
    return () => {
      for (const marker of recMarkersRef.current) {
        maps.Event.clearInstanceListeners(marker);
        marker.setMap(null);
      }
      recMarkersRef.current = [];
    };
  }, [sdkStatus, recommendedStations, spread]);

  useEffect(() => {
    if (sdkStatus !== 'ready' || !mapRef.current || !window.naver?.maps) return;
    const { maps } = window.naver;

    if (contextMarkerRef.current) {
      contextMarkerRef.current.setMap(null);
      contextMarkerRef.current = null;
    }

    if (!contextPin) return;

    contextMarkerRef.current = new maps.Marker({
      position: new maps.LatLng(contextPin.lat, contextPin.lng),
      map: mapRef.current,
      title: '선택한 위치',
      zIndex: 195,
      icon: {
        content: createRoutePinHtml('선택', '#0f172a'),
        anchor: new maps.Point(24, 30),
      },
    });

    return () => {
      if (contextMarkerRef.current) {
        contextMarkerRef.current.setMap(null);
        contextMarkerRef.current = null;
      }
    };
  }, [sdkStatus, contextPin]);

  const currentOrigin =
    typeof window !== 'undefined' ? window.location.origin : 'https://map.ct-studio.app';

  if (sdkStatus === 'missing_key' || sdkStatus === 'auth_error' || sdkStatus === 'load_error') {
    return (
      <div className="map-fallback">
        <div className="map-fallback-card">
          <div className="map-fallback-icon">
            {sdkStatus === 'missing_key' ? <MapPin size={28} /> : <AlertTriangle size={28} />}
          </div>
          <h2>
            {sdkStatus === 'missing_key'
              ? '네이버 지도 Client ID가 설정되지 않았습니다'
              : sdkStatus === 'auth_error'
                ? '네이버 지도 API 인증 실패'
                : '네이버 지도 스크립트 로드 실패'}
          </h2>
          {sdkStatus === 'missing_key' ? (
            <p>
              GitHub Repository의 <strong>Settings → Secrets and variables → Actions</strong>에{' '}
              <code>NAVER_MAP_CLIENT_ID</code>를 추가하거나, 로컬 개발 시 <code>.env.local</code>에{' '}
              <code>VITE_NAVER_MAP_CLIENT_ID</code>를 입력해 주세요.
            </p>
          ) : (
            <p>
              네이버 클라우드 플랫폼 콘솔의 <strong>Maps → Application → Web 서비스 URL</strong>에
              현재 접속 도메인(<code>{currentOrigin}</code>)이 등록되어 있는지 확인해 주세요.
              (구형 AI NAVER API가 아닌 신규 <strong>Maps</strong> 상품의 Client ID여야 합니다.)
            </p>
          )}
          <div className="map-fallback-meta">
            <span>현재 Origin</span>
            <code>{currentOrigin}</code>
          </div>
          <a
            className="map-fallback-link"
            href="https://console.ncloud.com/maps/application"
            target="_blank"
            rel="noreferrer"
          >
            네이버 클라우드 Maps 콘솔 열기
            <ExternalLink size={14} />
          </a>
        </div>
      </div>
    );
  }

  return (
    <div
      className="map-wrapper"
      onContextMenu={(e) => {
        if (onMapContextSelect) e.preventDefault();
      }}
    >
      <div
        ref={containerRef}
        className={`map-canvas ${pickTarget ? 'pick-mode' : ''} ${onMapContextSelect ? 'route-context-enabled' : ''} ${darkMode ? 'dark-map' : ''}`}
      />
      <Presence>{sdkStatus === 'loading' && (
        <div className="map-loading-overlay">네이버 지도를 불러오는 중...</div>
      )}</Presence>
    </div>
  );
}
