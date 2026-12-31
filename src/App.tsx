import { NEW_PERIOD } from './utils/newBadges';
import { StationBadge, AddedBadge } from './components/NewBadge';
import { hasChargeReading, loadTeslaVehicles } from './utils/teslaVehicles';
import { FoldBody, FoldButton, useWindowFold } from './components/WindowFold';
import { Presence } from './components/Presence';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Crosshair,
  Download,
  ExternalLink,
  List,
  Map as MapIcon,
  MapPin,
  RefreshCw,
  Route,
  Search,
  Settings,
  SlidersHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Zap,
  X,
} from 'lucide-react';
import { NaverMap } from './components/NaverMap';
import { RoutePanel } from './components/RoutePanel';
import { RouteDetourList } from './components/RouteDetourList';
import { StationDetail } from './components/StationDetail';
import { TeslaEmblem } from './components/TeslaEmblem';
import { TeslaLinkModal } from './components/TeslaLinkModal';
import { WaypointWarningToast } from './components/WaypointWarningToast';
import type {
  ActiveRoute,
  Coordinates,
  FilterState,
  MapPickTarget,
  NacsDataset,
  NacsStation,
  NacsStationWithDistance,
  RouteOption,
  RoutePoint,
  RouteRecommendation,
  RouteSection,
  RouteSummary,
  VehicleChargeState,
} from './types';
import {
  calcDistanceKm,
  formatDistance,
  getOperatorShortName,
  isMobileDevice,
  hasAvailabilityCount,
  isTeslaStation,
} from './utils/geo';
import {
  MAX_ROUTE_WAYPOINTS,
  ON_ROUTE_MAX_KM,
  type RouteIndex,
  buildRouteIndex,
  estimateDetourKm,
  evaluateRangeBasedRecommendation,
  isHighwayRestAreaStation,
  isOppositeDirectionRestArea,
  measureStationOnRoute,
  routeProgressKmAt,
  routeRangeWarningBand,
  waypointRangeWarning,
  normalizeSafetyMarginPct,
  parseSharedRouteFromSearch,
  parseSharedRouteIdFromSearch,
  parseSharedRoutePayload,
  pickRecommendedOnRouteStation,
} from './utils/route';
import {
  type AnalyticsConsent,
  disableGoogleAnalytics,
  enableGoogleAnalytics,
  getStoredConsent,
  saveConsent,
} from './utils/analytics';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const DEFAULT_CENTER: Coordinates = { lat: 37.5665, lng: 126.978 };
const STATUS_API_BASE = (
  import.meta.env.VITE_STATUS_API_URL ?? 'https://ct-nacs-status.ddno2898.workers.dev'
)
  .trim()
  .replace(/\/+$/, '');

interface LiveChargerPatch {
  stat: string;
  statUpdDt: string;
  lastTsdt?: string;
  lastTedt?: string;
  nowTsdt?: string;
}

interface LiveStatusSnapshot {
  ok?: boolean;
  updatedAt?: string;
  stations?: Record<string, { chargers?: Record<string, LiveChargerPatch> }>;
}

function pickNewerText(a?: string, b?: string): string {
  if (a && b) return a >= b ? a : b;
  return a || b || '';
}

function applyChargerPatch(
  charger: NacsStation['chargers'][number],
  patch: LiveChargerPatch,
  preferNewer = false,
) {
  const keepCurrent = Boolean(
    preferNewer &&
      charger.statUpdDt &&
      patch.statUpdDt &&
      patch.statUpdDt < charger.statUpdDt,
  );
  const nextStat = keepCurrent ? charger.stat : patch.stat || charger.stat;
  return {
    ...charger,
    stat: nextStat,
    statUpdDt: keepCurrent ? charger.statUpdDt : patch.statUpdDt || charger.statUpdDt,
    lastTsdt: pickNewerText(charger.lastTsdt, patch.lastTsdt),
    lastTedt: pickNewerText(charger.lastTedt, patch.lastTedt),
    nowTsdt: nextStat === '3' ? pickNewerText(charger.nowTsdt, patch.nowTsdt) : '',
  };
}

function mergeStatusSnapshot(
  dataset: NacsDataset,
  snapshot: LiveStatusSnapshot,
  skipStatIds?: Set<string>,
): NacsDataset {
  const liveStations = snapshot.stations;
  if (!liveStations) return dataset;

  const stations = dataset.stations.map((st) => {
    if (st.hasLiveStatus === false || skipStatIds?.has(st.statId)) return st;
    const patch = liveStations[st.statId]?.chargers;
    if (!patch) return st;

    let availableCount = 0;
    let chargingCount = 0;
    const chargers = st.chargers.map((ch) => {
      const chPatch = patch[ch.chgerId];
      const next = chPatch ? applyChargerPatch(ch, chPatch, true) : ch;
      if (next.stat === '2') availableCount += 1;
      if (next.stat === '3') chargingCount += 1;
      return next;
    });
    return { ...st, availableCount, chargingCount, chargers };
  });

  const snapTs = snapshot.updatedAt ? Date.parse(snapshot.updatedAt) : Number.NaN;
  const curTs = Date.parse(dataset.statusUpdatedAt || dataset.updatedAt || '');
  const statusUpdatedAt =
    Number.isFinite(snapTs) && (!Number.isFinite(curTs) || snapTs >= curTs)
      ? snapshot.updatedAt!
      : dataset.statusUpdatedAt;

  return {
    ...dataset,
    statusUpdatedAt,
    stations,
  };
}

function mergeSingleStationStatus(
  dataset: NacsDataset,
  statId: string,
  liveChargers: Record<string, LiveChargerPatch>,
): NacsDataset {
  let changed = false;
  const stations = dataset.stations.map((st) => {
    if (st.statId !== statId || st.hasLiveStatus === false) return st;
    changed = true;
    let availableCount = 0;
    let chargingCount = 0;
    const chargers = st.chargers.map((ch) => {
      const chPatch = liveChargers[ch.chgerId];
      const next = chPatch ? applyChargerPatch(ch, chPatch, true) : ch;
      if (next.stat === '2') availableCount += 1;
      if (next.stat === '3') chargingCount += 1;
      return next;
    });
    return { ...st, availableCount, chargingCount, chargers };
  });
  return changed ? { ...dataset, stations } : dataset;
}

async function checkForNewAppBundle(): Promise<boolean> {
  if (!import.meta.env.PROD || typeof document === 'undefined') {
    return false;
  }
  try {
    const currentScript = document.querySelector<HTMLScriptElement>(
      'script[type="module"][src*="assets/index-"]',
    );
    const currentMatch = currentScript
      ?.getAttribute('src')
      ?.match(/assets\/index-[A-Za-z0-9_-]+\.js/);
    const currentBundle = currentMatch?.[0];
    if (!currentBundle) return false;

    const res = await fetch(`${import.meta.env.BASE_URL}?_v=${Date.now()}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return false;

    const html = await res.text();
    const latestMatch = html.match(/assets\/index-[A-Za-z0-9_-]+\.js/);
    const latestBundle = latestMatch?.[0];
    if (!latestBundle || latestBundle === currentBundle) {
      return false;
    }

    try {
      if (window.sessionStorage.getItem('ct_nacs_reloaded_bundle') === latestBundle) {
        return false;
      }
      window.sessionStorage.setItem('ct_nacs_reloaded_bundle', latestBundle);
    } catch {
      // Ignore sessionStorage errors in restricted WebViews.
    }

    window.location.reload();
    return true;
  } catch {
    return false;
  }
}

function formatUpdatedAt(iso: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('ko-KR', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function insertWaypointInOrder(
  existing: RoutePoint[],
  newPoint: RoutePoint,
  newProgressKm: number | null | undefined,
  routeIndex: RouteIndex | null,
): RoutePoint[] {
  const deduped = existing.filter((wp) => wp.statId !== newPoint.statId);
  if (deduped.length >= MAX_ROUTE_WAYPOINTS) return deduped;

  const progressFor = (pt: RoutePoint, fallbackIndex: number): number => {
    if (!routeIndex) return fallbackIndex;
    const measured = measureStationOnRoute({ lat: pt.lat, lng: pt.lng }, routeIndex, 100);
    return measured ? measured.progressKm : fallbackIndex + routeIndex.totalKm;
  };

  const withOrder = deduped.map((wp, idx) => ({
    wp,
    order: progressFor(wp, idx),
  }));
  const nextOrder =
    newProgressKm != null && Number.isFinite(newProgressKm)
      ? newProgressKm
      : progressFor(newPoint, deduped.length);
  withOrder.push({ wp: newPoint, order: nextOrder });
  withOrder.sort((a, b) => a.order - b.order);
  return withOrder.map((item) => item.wp);
}

async function fetchStationDetour(
  activeRoute: ActiveRoute,
  station: NacsStationWithDistance,
  curIndex: RouteIndex | null,
  detourKm: number,
): Promise<RouteRecommendation> {
  const candidateWp: RoutePoint = {
    lat: station.lat,
    lng: station.lng,
    label: station.statNm,
    statId: station.statId,
  };
  const candidateWaypoints = insertWaypointInOrder(
    activeRoute.waypoints,
    candidateWp,
    station.routeProgressKm,
    curIndex,
  );

  const params = new URLSearchParams({
    start: `${activeRoute.start.lng.toFixed(6)},${activeRoute.start.lat.toFixed(6)}`,
    goal: `${activeRoute.goal.lng.toFixed(6)},${activeRoute.goal.lat.toFixed(6)}`,
    option: activeRoute.option,
    waypoints: candidateWaypoints
      .map((wp) => `${wp.lng.toFixed(6)},${wp.lat.toFixed(6)}`)
      .join('|'),
  });

  const unverified = {
    station,
    estimatedDetourKm: detourKm,
    extraDistanceM: null,
    extraDurationMs: null,
    previewRoute: null,
  };
  try {
    const res = await fetch(`${STATUS_API_BASE}/route?${params.toString()}`, {
      signal: AbortSignal.timeout(10000),
    });
    const payload = (await res.json()) as {
      ok?: boolean;
      option?: RouteOption;
      summary?: RouteSummary;
      path?: [number, number][];
      sections?: RouteSection[];
      controlledRanges?: [number, number][];
    };
    if (!res.ok || !payload.ok || !payload.summary ||
        !Number.isFinite(payload.summary.distance) || payload.summary.distance <= 0 ||
        !Number.isFinite(payload.summary.duration) || payload.summary.duration <= 0 ||
        !Array.isArray(payload.path) || payload.path.length < 2) return unverified;
    return {
      station,
      estimatedDetourKm: detourKm,
      extraDistanceM: Math.max(0, payload.summary.distance - activeRoute.summary.distance),
      extraDurationMs: Math.max(0, payload.summary.duration - activeRoute.summary.duration),
      previewRoute: {
        option: payload.option ?? activeRoute.option,
        start: activeRoute.start,
        goal: activeRoute.goal,
        waypoints: candidateWaypoints,
        summary: payload.summary,
        path: payload.path,
        sections: Array.isArray(payload.sections) ? payload.sections : [],
        controlledRanges: Array.isArray(payload.controlledRanges)
          ? payload.controlledRanges
          : [],
      },
    };
  } catch {
    return unverified;
  }
}

function requiresRoadAccessCheck(
  station: NacsStation,
  measured: ReturnType<typeof measureStationOnRoute>,
): boolean {
  return Boolean(measured && measured.offsetKm <= ON_ROUTE_MAX_KM &&
    !measured.roadName && !measured.onControlledRoad && !isHighwayRestAreaStation(station));
}

function isSignificantDetour(rec: RouteRecommendation): boolean {
  return (rec.extraDistanceM ?? 0) > 1000 || (rec.extraDurationMs ?? 0) > 5 * 60_000;
}

function isDetourReachable({ station, previewRoute }: RouteRecommendation, reachableKm: number | null): boolean {
  if (reachableKm === null) return true;
  if (!previewRoute) return false;
  const index = buildRouteIndex(previewRoute.path, undefined, undefined, 0);
  if (!index) return false;
  const progress = routeProgressKmAt(station, index, previewRoute.summary.distance / 1000);
  return progress !== null && progress <= reachableKm;
}

const VEHICLE_STATE_STORAGE_KEY = 'ct_nacs_vehicle_state_v1';
const TESLA_SESSION_STORAGE_KEY = 'ct_nacs_tesla_session_v1';
const DEFAULT_FILTERS: FilterState = {
    query: '',
    type: 'all',
    onlySupercharger: false,
    excludeSupercharger: false,
    onlyAvailable: false,
    onlyFreeParking: false,
    onlyPublic: false,
  };

const THEME_STORAGE_KEY = 'ct_nacs_theme_v1';
const VEHICLE_AUTO_REFRESH_MS = 30 * 60 * 1000;

const DEFAULT_VEHICLE_STATE: VehicleChargeState = {
  enabled: false,
  source: 'tesla',
  batteryLevel: 0,
  estRangeKm: 0,
  safetyMarginPct: 10,
};

function loadStoredDarkMode(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY) === 'dark';
  } catch {
    return false;
  }
}

// Persist preferences only. Telemetry is valid for the current foreground session.
function vehiclePreferences(state: Partial<VehicleChargeState>) {
  return {
    source: 'tesla' as const,
    enabled: state.enabled === true,
    vin: state.vin,
    vehicleName: state.vehicleName,
    safetyMarginPct: normalizeSafetyMarginPct(state.safetyMarginPct),
  };
}

function loadStoredVehicleState(): VehicleChargeState {
  if (typeof window === 'undefined') return DEFAULT_VEHICLE_STATE;
  try {
    const raw = window.localStorage.getItem(VEHICLE_STATE_STORAGE_KEY);
    if (!raw) return DEFAULT_VEHICLE_STATE;
    const parsed = JSON.parse(raw) as Partial<VehicleChargeState>;
    const safetyMarginPct = normalizeSafetyMarginPct(parsed.safetyMarginPct);
    if (parsed.source !== 'tesla') return { ...DEFAULT_VEHICLE_STATE, safetyMarginPct };
    return { ...DEFAULT_VEHICLE_STATE, ...vehiclePreferences(parsed) };
  } catch {
    return DEFAULT_VEHICLE_STATE;
  }
}

function loadStoredTeslaSession(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const session = new URLSearchParams(window.location.hash.slice(1)).get('tesla_session');
    if (session && /^[a-f0-9]{16,128}$/i.test(session)) return session;
    const raw = window.localStorage.getItem(TESLA_SESSION_STORAGE_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function App() {
  const [dataset, setDataset] = useState<NacsDataset | null>(null);
  // Expire badges even when the map stays open without a status change.
  useEffect(() => {
    if (!dataset) return;
    const now = Date.now();
    let next = Infinity;
    for (const station of dataset.stations) {
      for (const date of [station.firstSeenAt, ...station.chargers.map(c => c.addedAt)]) {
        if (!date) continue;
        const expiry = Date.parse(date) + NEW_PERIOD;
        if (expiry > now) next = Math.min(next, expiry);
      }
    }
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => {
      setDataset(prev => prev && { ...prev, stations: [...prev.stations] });
    }, next - now + 1);
    return () => window.clearTimeout(timer);
  }, [dataset]);

  const [dataError, setDataError] = useState<string | null>(null);
  const [loadingData, setLoadingData] = useState(true);
  const [splashPhase, setSplashPhase] = useState<'show' | 'leaving' | 'gone'>('show');
  const [refreshingData, setRefreshingData] = useState(false);
  const [stationLiveChecking, setStationLiveChecking] = useState(false);
  const [stationLiveCheckedAt, setStationLiveCheckedAt] = useState<Record<string, string>>({});
  const lastFetchAtRef = useRef<number>(0);
  const stationReqSeqRef = useRef<number>(0);
  const datasetRef = useRef<NacsDataset | null>(null);
  datasetRef.current = dataset;
  const recentLiveStationRef = useRef<Record<string, number>>({});
  const lastVersionCheckRef = useRef<number>(0);

  const [userLocation, setUserLocation] = useState<Coordinates | null>(null);
  const [gpsStatus, setGpsStatus] = useState<'idle' | 'locating' | 'ready' | 'error'>('idle');
  const [requestLocationOnLoad] = useState(isMobileDevice);
  const showLocationNotice =
    !userLocation && (gpsStatus === 'error' || (requestLocationOnLoad && gpsStatus === 'idle'));
  const [gpsPermission, setGpsPermission] = useState<'unknown' | 'prompt' | 'granted' | 'denied'>(
    'unknown',
  );
  const [gpsError, setGpsError] = useState<string | null>(null);
  const [installPromptEvent, setInstallPromptEvent] = useState<BeforeInstallPromptEvent | null>(
    null,
  );
  const [isStandalone, setIsStandalone] = useState(false);
  const installFold = useWindowFold();
  const locationFold = useWindowFold();
  const consentFold = useWindowFold();
  const [showIosInstallGuide, setShowIosInstallGuide] = useState(false);
  const [analyticsConsent, setAnalyticsConsent] = useState<AnalyticsConsent>(() =>
    getStoredConsent(),
  );
  const [listCollapsed, setListCollapsed] = useState(false);
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const [darkMode, setDarkMode] = useState<boolean>(() => loadStoredDarkMode());
  useEffect(() => {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, darkMode ? 'dark' : 'light');
    } catch {
      // Ignore storage errors.
    }
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = darkMode ? 'dark' : 'light';
    }
  }, [darkMode]);
  useEffect(() => {
    if (analyticsConsent === 'accepted') {
      enableGoogleAnalytics();
    }
  }, [analyticsConsent]);

  const handleAcceptAnalytics = useCallback(() => {
    saveConsent('accepted');
    setAnalyticsConsent('accepted');
    enableGoogleAnalytics();
  }, []);

  const handleDeclineAnalytics = useCallback(() => {
    saveConsent('declined');
    setAnalyticsConsent('declined');
    disableGoogleAnalytics();
  }, []);

  const isIosSafari = useMemo(() => {
    if (typeof navigator === 'undefined') return false;
    return /iPhone|iPad|iPod/i.test(navigator.userAgent);
  }, []);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const [mobileView, setMobileView] = useState<'map' | 'list'>('map');
  const [centerTarget, setCenterTarget] = useState<{
    coords: Coordinates;
    zoom?: number;
    seq: number;
  }>({
    coords: DEFAULT_CENTER,
    zoom: 12,
    seq: 0,
  });

  const [filters, setFilters] = useState<FilterState>(DEFAULT_FILTERS);
  const hasFilter = filters.type !== 'all' || filters.onlySupercharger || filters.excludeSupercharger ||
    filters.onlyAvailable || filters.onlyFreeParking || filters.onlyPublic;

  const initialSharedRoute = useMemo(() => {
    if (typeof window === 'undefined') return null;
    return parseSharedRouteFromSearch(window.location.search);
  }, []);
  const initialSharedRouteId = useMemo(() => {
    if (typeof window === 'undefined') return null;
    return parseSharedRouteIdFromSearch(window.location.search);
  }, []);

  const [routeModeOpen, setRouteModeOpen] = useState<boolean>(() =>
    Boolean(initialSharedRoute || initialSharedRouteId),
  );
  const [routeStart, setRouteStart] = useState<RoutePoint | null>(
    () => initialSharedRoute?.start ?? null,
  );
  const [routeGoal, setRouteGoal] = useState<RoutePoint | null>(
    () => initialSharedRoute?.goal ?? null,
  );
  const [routeWaypoints, setRouteWaypoints] = useState<RoutePoint[]>(
    () => initialSharedRoute?.waypoints ?? [],
  );
  const [routeOption, setRouteOption] = useState<RouteOption>(
    () => initialSharedRoute?.option ?? 'traoptimal',
  );
  const [showAllStationsWithRoute, setShowAllStationsWithRoute] = useState<boolean>(false);
  const [activeRoute, setActiveRoute] = useState<ActiveRoute | null>(null);
  const [routeLoading, setRouteLoading] = useState(false);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [pickTarget, setPickTarget] = useState<MapPickTarget>(null);
  const [recommendations, setRecommendations] = useState<RouteRecommendation[]>([]);
  const [recLoading, setRecLoading] = useState(false);
  const [showRecsManually, setShowRecsManually] = useState(false);
  const [mobileOnRouteCollapsed, setMobileOnRouteCollapsed] = useState(false);
  const [mapContextPrompt, setMapContextPrompt] = useState<{
    coords: Coordinates;
    offset?: { x: number; y: number };
    label: string;
    loadingLabel: boolean;
  } | null>(null);
  const [showTeslaModal, setShowTeslaModal] = useState(false);
  const [teslaOAuthNotice, setTeslaOAuthNotice] = useState<string | null>(null);
  const [teslaSessionId, setTeslaSessionId] = useState<string | null>(() =>
    loadStoredTeslaSession(),
  );
  const clearTeslaSession = useCallback(() => setTeslaSessionId(null), []);
  const [vehicleState, setVehicleState] = useState<VehicleChargeState>(() =>
    loadStoredVehicleState(),
  );
  const vehicleStateRef = useRef<VehicleChargeState>(vehicleState);
  vehicleStateRef.current = vehicleState;
  const [vehicleRefreshing, setVehicleRefreshing] = useState(false);
  const vehicleRequestRef = useRef<AbortController | null>(null);
  const currentSessionRef = useRef(teslaSessionId);
  currentSessionRef.current = teslaSessionId;
  const startupSessionRef = useRef<string | null>(null);
  const lastVehicleAutoAttemptAtRef = useRef<number>(0);
  const [vehicleRefreshNote, setVehicleRefreshNote] = useState<string | null>(null);
  const vehicleNoteTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (vehicleNoteTimerRef.current !== null) {
        window.clearTimeout(vehicleNoteTimerRef.current);
      }
    };
  }, []);

  const showVehicleNote = useCallback((note: string) => {
    setVehicleRefreshNote(note);
    if (vehicleNoteTimerRef.current !== null) {
      window.clearTimeout(vehicleNoteTimerRef.current);
    }
    vehicleNoteTimerRef.current = window.setTimeout(() => {
      setVehicleRefreshNote(null);
    }, 3500);
  }, []);

  const refreshVehicleChargeState = useCallback(
    async (silent: boolean, startup = false) => {
      const initialVin = vehicleStateRef.current.vin;
      let vin = initialVin;
      let vehicleName = vehicleStateRef.current.vehicleName;
      if (!STATUS_API_BASE || !teslaSessionId || (!vin && !startup) || vehicleRequestRef.current) return;
      const request = new AbortController();
      vehicleRequestRef.current = request;
      const isCurrent = () =>
        !request.signal.aborted &&
        currentSessionRef.current === teslaSessionId && vehicleStateRef.current.vin === initialVin;
      let timeout: number | undefined;
      setVehicleRefreshing(true);
      lastVehicleAutoAttemptAtRef.current = Date.now();
      try {
        if (!vin) {
          const list = await loadTeslaVehicles(STATUS_API_BASE, teslaSessionId);
          if (!isCurrent()) return;
          if (list.status === 401) {
            setTeslaSessionId(null);
            return;
          }
          if (!list.ok || !list.payload.ok) return;
          // 설정 창과 동일하게 저장된 선택이 없으면 첫 번째 차량을 사용한다.
          const first = list.payload.vehicles?.[0];
          vin = first?.vin || first?.id;
          if (!vin) return;
          vehicleName = first?.displayName;
        }
        timeout = window.setTimeout(() => request.abort(), 15000);
        const res = await fetch(
          `${STATUS_API_BASE}/tesla/charge-state?vin=${encodeURIComponent(vin)}&wake=0`,
          {
            headers: { 'X-Tesla-Session': teslaSessionId },
            cache: 'no-store',
            signal: request.signal,
          },
        );
        const payload = (await res.json()) as {
          ok?: boolean;
          asleep?: boolean;
          error?: string;
          batteryLevel?: number;
          estRangeKm?: number;
          ratedRangeKm?: number;
          chargingState?: string;
          chargeLimitSoc?: number;
          fetchedAt?: string;
        };

        if (!isCurrent()) return;
        if (res.status === 401) {
          setTeslaSessionId(null);
          if (!silent) {
            showVehicleNote('테슬라 연동 만료 · 설정에서 재연결');
          }
          return;
        }
        if (payload.asleep) {
          if (!silent) {
            showVehicleNote('차량 절전 중 · 설정에서 깨워 조회');
          }
          return;
        }
        if (!res.ok || !payload.ok || !hasChargeReading(payload)) {
          if (!silent) {
            showVehicleNote('충전 상태 조회 실패');
          }
          return;
        }

        setVehicleState((prev) => ({
          ...prev,
          enabled: prev.source === 'tesla' ? prev.enabled : true,
          source: 'tesla',
          vin,
          vehicleName: vehicleName || 'Tesla 차량',
          batteryLevel: payload.batteryLevel,
          estRangeKm: payload.estRangeKm,
          ratedRangeKm: payload.ratedRangeKm,
          chargingState: payload.chargingState,
          chargeLimitSoc: payload.chargeLimitSoc,
          safetyMarginPct: normalizeSafetyMarginPct(prev.safetyMarginPct),
          fetchedAt: payload.fetchedAt,
        }));
        showVehicleNote(silent ? '배터리 자동 갱신됨' : '최신 상태 반영됨');
      } catch {
        if (!silent && vehicleRequestRef.current === request) {
          showVehicleNote('충전 상태 조회 실패');
        }
      } finally {
        window.clearTimeout(timeout);
        if (vehicleRequestRef.current === request) {
          vehicleRequestRef.current = null;
          setVehicleRefreshing(false);
        }
      }
    },
    [teslaSessionId, showVehicleNote],
  );

  const handleQuickRefreshVehicle = useCallback(
    () => refreshVehicleChargeState(false),
    [refreshVehicleChargeState],
  );

  const maybeAutoRefreshVehicle = useCallback(() => {
    const cur = vehicleStateRef.current;
    if (!STATUS_API_BASE || !teslaSessionId) return;
    if (vehicleRequestRef.current) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;

    if (startupSessionRef.current !== teslaSessionId) {
      startupSessionRef.current = teslaSessionId;
      void refreshVehicleChargeState(true, true);
      return;
    }
    if (!cur.enabled || !cur.vin) return;

    const fetchedTs = cur.fetchedAt ? Date.parse(cur.fetchedAt) : 0;
    const now = Date.now();
    const isDataStale = !Number.isFinite(fetchedTs) || now - fetchedTs >= VEHICLE_AUTO_REFRESH_MS;
    const isCooldownElapsed = now - lastVehicleAutoAttemptAtRef.current >= VEHICLE_AUTO_REFRESH_MS;
    if (isDataStale && isCooldownElapsed) {
      void refreshVehicleChargeState(true);
    }
  }, [teslaSessionId, refreshVehicleChargeState]);

  useEffect(() => {
    if (!teslaSessionId) {
      startupSessionRef.current = null;
      return;
    }
    maybeAutoRefreshVehicle();
    const invalidate = () => {
      startupSessionRef.current = null;
      vehicleRequestRef.current?.abort();
      vehicleRequestRef.current = null;
      setVehicleRefreshing(false);
      setVehicleRefreshNote(null);
      setVehicleState(prev => ({ ...DEFAULT_VEHICLE_STATE, ...vehiclePreferences(prev) }));
    };
    const handleResume = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        maybeAutoRefreshVehicle();
      }
    };
    const handleVisibility = () => document.hidden ? invalidate() : handleResume();
    window.addEventListener('pagehide', invalidate);
    window.addEventListener('pageshow', handleResume);
    window.addEventListener('focus', handleResume);
    document.addEventListener('visibilitychange', handleVisibility);
    const timer = window.setInterval(maybeAutoRefreshVehicle, 60_000);
    return () => {
      window.removeEventListener('pagehide', invalidate);
      window.removeEventListener('pageshow', handleResume);
      window.removeEventListener('focus', handleResume);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.clearInterval(timer);
    };
  }, [teslaSessionId, maybeAutoRefreshVehicle]);

  useEffect(() => {
    try {
      window.localStorage.setItem(VEHICLE_STATE_STORAGE_KEY, JSON.stringify(vehiclePreferences(vehicleState)));
    } catch {
      // Ignore storage errors.
    }
  }, [vehicleState]);

  useEffect(() => {
    try {
      if (teslaSessionId) {
        window.localStorage.setItem(TESLA_SESSION_STORAGE_KEY, teslaSessionId);
      } else {
        window.localStorage.removeItem(TESLA_SESSION_STORAGE_KEY);
      }
    } catch {
      // Ignore storage errors.
    }
  }, [teslaSessionId]);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.location.hash) return;
    const rawHash = window.location.hash.replace(/^#/, '');
    if (!rawHash.includes('tesla_session=') && !rawHash.includes('tesla_error=')) return;
    const hashParams = new URLSearchParams(rawHash);
    const session = hashParams.get('tesla_session');
    const oauthErr = hashParams.get('tesla_error');
    if (session && /^[a-f0-9]{16,128}$/i.test(session)) {
      setTeslaSessionId(session);
      setTeslaOAuthNotice(null);
      setShowTeslaModal(true);
    } else if (oauthErr) {
      setTeslaOAuthNotice(`테슬라 연동 실패: ${oauthErr}`);
      setShowTeslaModal(true);
    }
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }, []);
  const routeReqSeqRef = useRef<number>(0);
  const recReqSeqRef = useRef<number>(0);
  const contextGeocodeSeqRef = useRef<number>(0);
  const mapStageRef = useRef<HTMLElement | null>(null);

  const loadDataset = useCallback(async (silent = false) => {
    if (!silent) {
      setLoadingData(true);
      setDataError(null);
    }
    setRefreshingData(true);
    try {
      const statusPromise = STATUS_API_BASE
        ? fetch(`${STATUS_API_BASE}/status?t=${Date.now()}`, {
            cache: 'no-store',
            signal: AbortSignal.timeout(10000),
          })
            .then(async (r) => (r.ok ? ((await r.json()) as LiveStatusSnapshot) : null))
            .catch(() => null)
        : Promise.resolve(null);

      if (silent && datasetRef.current) {
        const liveSnapshot = await statusPromise;
        if (liveSnapshot?.ok && liveSnapshot.stations) {
          const nowMs = Date.now();
          const skipIds = new Set<string>();
          for (const [id, ts] of Object.entries(recentLiveStationRef.current)) {
            if (nowMs - ts < 2 * 60 * 1000) {
              skipIds.add(id);
            }
          }
          setDataset((prev) =>
            prev ? mergeStatusSnapshot(prev, liveSnapshot, skipIds) : prev,
          );
        }
        setDataError(null);
        lastFetchAtRef.current = Date.now();
        return;
      }

      const masterUrl = `${import.meta.env.BASE_URL}data/nacs.json?t=${Date.now()}`;
      const [res, liveSnapshot] = await Promise.all([
        fetch(masterUrl, { cache: 'no-store' }),
        statusPromise,
      ]);
      if (!res.ok) {
        throw new Error(`데이터 로드 실패 (HTTP ${res.status})`);
      }
      const rawJson = (await res.json()) as NacsDataset;
      const merged =
        liveSnapshot?.ok && liveSnapshot.stations
          ? mergeStatusSnapshot(rawJson, liveSnapshot)
          : rawJson;

      setDataset(merged);
      setDataError(null);
      lastFetchAtRef.current = Date.now();
    } catch (err) {
      if (!silent) {
        setDataError(err instanceof Error ? err.message : '충전소 데이터를 불러오지 못했습니다.');
      }
    } finally {
      if (!silent) {
        setLoadingData(false);
      }
      setRefreshingData(false);
    }
  }, []);

  const requestGps = useCallback((moveMap = true) => {
    if (!('geolocation' in navigator)) {
      setGpsStatus('error');
      setGpsError('이 브라우저는 GPS 위치 기능을 지원하지 않습니다.');
      return;
    }

    setGpsStatus('locating');
    setGpsError(null);

    navigator.geolocation.getCurrentPosition(
      (position) => {
        const coords: Coordinates = {
          lat: position.coords.latitude,
          lng: position.coords.longitude,
        };
        setUserLocation(coords);
        setGpsStatus('ready');
        setGpsPermission('granted');
        if (moveMap) {
          setCenterTarget((prev) => ({ coords, zoom: 13, seq: prev.seq + 1 }));
        }
      },
      (err) => {
        setGpsStatus('error');
        switch (err.code) {
          case err.PERMISSION_DENIED:
            setGpsPermission('denied');
            setGpsError('위치 권한이 거부되었습니다. 브라우저 주소창 왼쪽 설정에서 위치를 허용한 뒤 다시 시도해 주세요.');
            break;
          case err.POSITION_UNAVAILABLE:
            setGpsError('현재 위치 정보를 가져올 수 없습니다.');
            break;
          case err.TIMEOUT:
            setGpsError('위치 확인 시간이 초과되었습니다.');
            break;
          default:
            setGpsError('위치 확인 중 오류가 발생했습니다.');
        }
      },
      {
        enableHighAccuracy: true,
        timeout: 10000,
        maximumAge: 60000,
      },
    );
  }, []);

  useEffect(() => {
    void loadDataset();
    if (!requestLocationOnLoad) return;

    const shouldMoveMapOnGps = !(initialSharedRoute || initialSharedRouteId);

    let permissionStatus: PermissionStatus | null = null;
    const handlePermChange = () => {
      if (!permissionStatus) return;
      setGpsPermission(permissionStatus.state);
      if (permissionStatus.state === 'granted') {
        requestGps(shouldMoveMapOnGps);
      }
    };

    if ('permissions' in navigator && typeof navigator.permissions.query === 'function') {
      navigator.permissions
        .query({ name: 'geolocation' })
        .then((status) => {
          permissionStatus = status;
          setGpsPermission(status.state);
          status.addEventListener('change', handlePermChange);
          if (status.state !== 'denied') {
            requestGps(shouldMoveMapOnGps);
          } else {
            setGpsStatus('error');
            setGpsError(
              '위치 권한이 차단되어 있습니다. 브라우저 사이트 설정에서 위치를 허용한 뒤 다시 시도해 주세요.',
            );
          }
        })
        .catch(() => {
          requestGps(shouldMoveMapOnGps);
        });
    } else {
      requestGps(shouldMoveMapOnGps);
    }

    return () => {
      permissionStatus?.removeEventListener('change', handlePermChange);
    };
  }, [loadDataset, requestGps, initialSharedRoute, initialSharedRouteId, requestLocationOnLoad]);

  useEffect(() => {
    const AUTO_REFRESH_MS = 60_000;
    const VISIBILITY_THROTTLE_MS = 20_000;
    const VERSION_CHECK_THROTTLE_MS = 3 * 60 * 1000;

    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadDataset(true);
      }
    }, AUTO_REFRESH_MS);

    const handleResume = () => {
      if (document.visibilityState !== 'visible') return;

      const now = Date.now();
      if (now - lastVersionCheckRef.current >= VERSION_CHECK_THROTTLE_MS) {
        lastVersionCheckRef.current = now;
        void checkForNewAppBundle().then((reloaded) => {
          if (!reloaded && Date.now() - lastFetchAtRef.current >= VISIBILITY_THROTTLE_MS) {
            void loadDataset(true);
          }
        });
        return;
      }

      if (now - lastFetchAtRef.current >= VISIBILITY_THROTTLE_MS) {
        void loadDataset(true);
      }
    };

    document.addEventListener('visibilitychange', handleResume);
    window.addEventListener('focus', handleResume);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', handleResume);
      window.removeEventListener('focus', handleResume);
    };
  }, [loadDataset]);

  useEffect(() => {
    const nav = navigator as Navigator & { standalone?: boolean };
    const standalone =
      window.matchMedia?.('(display-mode: standalone)').matches || Boolean(nav.standalone);
    setIsStandalone(standalone);

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setInstallPromptEvent(e as BeforeInstallPromptEvent);
    };

    const handleAppInstalled = () => {
      setIsStandalone(true);
      setInstallPromptEvent(null);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
    };
  }, []);

  const handleInstallClick = useCallback(async () => {
    if (installPromptEvent) {
      await installPromptEvent.prompt();
      const choice = await installPromptEvent.userChoice;
      if (choice.outcome === 'accepted') {
        setInstallPromptEvent(null);
      }
      return;
    }
    if (isIosSafari) {
      installFold.setFolded(false);
      setShowIosInstallGuide(true);
    }
  }, [installPromptEvent, isIosSafari]);

  const routeIndex = useMemo(
    () =>
      activeRoute
        ? buildRouteIndex(activeRoute.path, activeRoute.sections, activeRoute.controlledRanges)
        : null,
    [activeRoute],
  );

  const routeMeasurements = useMemo(() => {
    const matches = new Map<string, ReturnType<typeof measureStationOnRoute>>();
    if (!routeIndex) return matches;
    const maxCheckKm = Math.max(40, routeIndex.totalKm * 0.45);
    for (const station of dataset?.stations ?? []) {
      matches.set(station.statId, measureStationOnRoute(station, routeIndex, maxCheckKm));
    }
    return matches;
  }, [routeIndex, dataset?.stations]);

  const routeAccessCache = useRef(new WeakMap<ActiveRoute, Map<string, Promise<RouteRecommendation>>>());
  const [routeAccess, setRouteAccess] = useState<{
    route: ActiveRoute;
    results: Map<string, RouteRecommendation>;
  } | null>(null);
  const routeAccessResults = routeAccess?.route === activeRoute ? routeAccess?.results : undefined;

  useEffect(() => {
    if (!activeRoute || !routeIndex || !STATUS_API_BASE ||
        activeRoute.waypoints.length >= MAX_ROUTE_WAYPOINTS) return;
    const candidates = (dataset?.stations ?? []).filter((station) =>
      !activeRoute.waypoints.some((wp) => wp.statId === station.statId) &&
      requiresRoadAccessCheck(station, routeMeasurements.get(station.statId) ?? null),
    );
    if (!candidates.length) return;

    let cache = routeAccessCache.current.get(activeRoute);
    if (!cache) {
      cache = new Map();
      routeAccessCache.current.set(activeRoute, cache);
    }
    const pending = cache;
    let cancelled = false;
    async function checkBatches(route: ActiveRoute, index: RouteIndex) {
      const results = new Map<string, RouteRecommendation>();
      for (let start = 0; start < candidates.length && !cancelled; start += 3) {
        await Promise.all(candidates.slice(start, start + 3).map(async (station) => {
          const progressKm = routeMeasurements.get(station.statId)?.progressKm ?? null;
          let request = pending.get(station.statId);
          if (!request) {
            request = fetchStationDetour(route, { ...station, distanceKm: null, routeProgressKm: progressKm }, index, 0);
            pending.set(station.statId, request);
          }
          results.set(station.statId, await request);
        }));
      }
      if (!cancelled) setRouteAccess({ route, results });
    }
    void checkBatches(activeRoute, routeIndex);
    return () => { cancelled = true; };
  }, [activeRoute, routeIndex, dataset?.stations, routeMeasurements]);

  const { stationsWithDistance, onRouteCount, detourCandidates, verifiedDetours } = useMemo(() => {
    const stations = dataset?.stations ?? [];
    const normalizedQuery = activeRoute ? '' : filters.query.trim().toLowerCase();

    const filtered = stations.filter((st) => {
      if (filters.type === '09' && !st.hasPureNacs) return false;
      if (filters.type === '10' && !st.hasComboNacs) return false;
      if (filters.onlySupercharger && !isTeslaStation(st)) return false;
      if (filters.excludeSupercharger && isTeslaStation(st)) return false;
      if (filters.onlyAvailable && (st.hasLiveStatus === false || st.availableCount === 0)) {
        return false;
      }
      if (filters.onlyFreeParking && st.parkingFree !== 'Y') return false;
      if (filters.onlyPublic && st.limitYn === 'Y') return false;

      if (normalizedQuery) {
        const haystack =
          `${st.statNm} ${st.addr} ${st.busiNm} ${st.location}`.toLowerCase();
        if (!haystack.includes(normalizedQuery)) return false;
      }
      return true;
    });

    const waypointStatIds = new Set(
      (activeRoute?.waypoints ?? [])
        .map((wp) => wp.statId)
        .filter((id): id is string => Boolean(id)),
    );
    let routeMatches = 0;
    const rawDetourCandidates: Array<{ station: NacsStationWithDistance; detourKm: number }> = [];
    const verifiedDetours: RouteRecommendation[] = [];
    const fallbackPool: NacsStationWithDistance[] = [];

    const mapped: NacsStationWithDistance[] = filtered.map((st) => {
      const distanceKm = userLocation
        ? calcDistanceKm(userLocation, { lat: st.lat, lng: st.lng })
        : null;

      if (!routeIndex || !activeRoute) {
        return { ...st, distanceKm };
      }

      const isRouteWaypoint = waypointStatIds.has(st.statId);
      const measured = routeMeasurements.get(st.statId);
      const restTarget = { statId: st.statId, statNm: st.statNm, addr: st.addr };
      const isOppositeRest = measured
        ? isOppositeDirectionRestArea(restTarget, measured.side, {
            dirX: measured.dirX,
            dirY: measured.dirY,
          })
        : false;
      const blockedByControlledRoad = Boolean(
        measured && measured.onControlledRoad && !isHighwayRestAreaStation(restTarget),
      );
      const needsAccessCheck = !isRouteWaypoint && requiresRoadAccessCheck(st, measured ?? null);
      const access = needsAccessCheck ? routeAccessResults?.get(st.statId) : undefined;
      const isOnRoute = Boolean(
        isRouteWaypoint ||
          (measured &&
            measured.offsetKm <= ON_ROUTE_MAX_KM &&
            !isOppositeRest &&
            !blockedByControlledRoad &&
            (!needsAccessCheck || (access?.previewRoute && !isSignificantDetour(access)))),
      );

      if (isOnRoute) {
        routeMatches += 1;
      }

      const enriched: NacsStationWithDistance = {
        ...st,
        distanceKm,
        routeOffsetKm: measured ? measured.offsetKm : null,
        routeProgressKm: measured ? measured.progressKm : null,
        isOnRoute,
        isRouteWaypoint,
      };

      if (access?.previewRoute && !isOnRoute && !isOppositeRest) {
        verifiedDetours.push({ ...access, station: enriched });
      }
      if (!needsAccessCheck && !isOnRoute && !isRouteWaypoint && !isOppositeRest) {
        if (measured) {
          rawDetourCandidates.push({
            station: enriched,
            detourKm: estimateDetourKm(
              { lat: st.lat, lng: st.lng },
              routeIndex,
              measured.progressKm,
            ),
          });
        } else {
          fallbackPool.push(enriched);
        }
      }

      return enriched;
    });

    rawDetourCandidates.sort((a, b) => a.detourKm - b.detourKm);
    let topCandidates = rawDetourCandidates.slice(0, 5);

    if (topCandidates.length === 0 && activeRoute && fallbackPool.length > 0) {
      const directSpanKm = Math.max(1, calcDistanceKm(activeRoute.start, activeRoute.goal));
      topCandidates = fallbackPool
        .map((st) => ({
          station: st,
          detourKm: Math.max(
            0,
            calcDistanceKm(activeRoute.start, st) + calcDistanceKm(st, activeRoute.goal) - directSpanKm,
          ),
        }))
        .sort((a, b) => a.detourKm - b.detourKm)
        .slice(0, 3);
    }

    const visibleList =
      activeRoute && !showAllStationsWithRoute
        ? mapped.filter((st) => Boolean(st.isOnRoute))
        : mapped;

    visibleList.sort((a, b) => {
      if (activeRoute) {
        const aOn = a.isOnRoute ? 1 : 0;
        const bOn = b.isOnRoute ? 1 : 0;
        if (aOn !== bOn) return bOn - aOn;
        if (a.routeProgressKm != null && b.routeProgressKm != null) {
          return a.routeProgressKm - b.routeProgressKm;
        }
        if (a.routeProgressKm != null) return -1;
        if (b.routeProgressKm != null) return 1;
      }
      if (a.distanceKm !== null && b.distanceKm !== null) {
        return a.distanceKm - b.distanceKm;
      }
      if (b.availableCount !== a.availableCount) {
        return b.availableCount - a.availableCount;
      }
      return a.statNm.localeCompare(b.statNm, 'ko');
    });

    return {
      stationsWithDistance: visibleList,
      onRouteCount: routeMatches,
      detourCandidates: topCandidates,
      verifiedDetours,
    };
  }, [dataset, filters, userLocation, activeRoute, routeIndex, showAllStationsWithRoute, routeMeasurements, routeAccessResults]);

  const mapStations = useMemo(() => {
    if (!selectedId || !dataset) return stationsWithDistance;
    if (stationsWithDistance.some((st) => st.statId === selectedId)) {
      return stationsWithDistance;
    }
    const found = dataset.stations.find((st) => st.statId === selectedId);
    if (!found) return stationsWithDistance;
    const distanceKm = userLocation
      ? calcDistanceKm(userLocation, { lat: found.lat, lng: found.lng })
      : null;
    return [...stationsWithDistance, { ...found, distanceKm }];
  }, [stationsWithDistance, selectedId, dataset, userLocation]);

  const selectedStation = useMemo(
    () => mapStations.find((st) => st.statId === selectedId) ?? null,
    [mapStations, selectedId],
  );

  const onRouteStations = useMemo(
    () => (activeRoute ? stationsWithDistance.filter((st) => Boolean(st.isOnRoute)) : []),
    [activeRoute, stationsWithDistance],
  );

  const rangeStations = useMemo(() => {
    if (!activeRoute || !routeIndex || !vehicleState.enabled) return onRouteStations;
    const fullIndex = buildRouteIndex(activeRoute.path, undefined, undefined, 0);
    const distanceKm = activeRoute.summary.distance / 1000 || routeIndex.totalKm;
    return fullIndex
      ? onRouteStations.map((station) => ({
          ...station,
          routeProgressKm: routeProgressKmAt(station, fullIndex, distanceKm),
        }))
      : onRouteStations;
  }, [activeRoute, routeIndex, onRouteStations, vehicleState.enabled]);

  const rangeAdvice = useMemo(() => {
    if (!activeRoute || !routeIndex || !vehicleState.enabled || !vehicleState.fetchedAt || !teslaSessionId) return null;
    const distanceKm = activeRoute.summary.distance / 1000 || routeIndex.totalKm;
    return evaluateRangeBasedRecommendation(rangeStations, distanceKm, vehicleState);
  }, [activeRoute, routeIndex, rangeStations, vehicleState, teslaSessionId]);

  const routeWarnings = useMemo(() => new Map(
    rangeStations.map((station) => [
      station.statId,
      routeRangeWarningBand(station.routeProgressKm ?? null, rangeAdvice),
    ]),
  ), [rangeStations, rangeAdvice]);

  const recommendedOnRouteStationId = useMemo(() => {
    if (!activeRoute || !routeIndex) return null;
    if (rangeAdvice?.active) {
      return rangeAdvice.recommendedStationId;
    }
    return pickRecommendedOnRouteStation(onRouteStations, routeIndex.totalKm);
  }, [activeRoute, routeIndex, onRouteStations, rangeAdvice]);

  const refreshSingleStation = useCallback((statId: string) => {
    const seq = ++stationReqSeqRef.current;
    if (!STATUS_API_BASE) {
      setStationLiveChecking(false);
      return;
    }

    setStationLiveChecking(true);
    fetch(`${STATUS_API_BASE}/station?statId=${encodeURIComponent(statId)}&t=${Date.now()}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
    })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as {
          ok?: boolean;
          fetchedAt?: string;
          chargers?: Record<string, LiveChargerPatch>;
        };
      })
      .then((payload) => {
        if (!payload?.ok || !payload.chargers) return;
        recentLiveStationRef.current[statId] = Date.now();
        setDataset((prev) =>
          prev ? mergeSingleStationStatus(prev, statId, payload.chargers!) : prev,
        );
        if (payload.fetchedAt) {
          setStationLiveCheckedAt((prev) => ({
            ...prev,
            [statId]: payload.fetchedAt!,
          }));
        }
      })
      .catch(() => {
        // Ignore transient or unconfigured live lookup failures; snapshot data remains visible.
      })
      .finally(() => {
        if (stationReqSeqRef.current === seq) {
          setStationLiveChecking(false);
        }
      });
  }, []);

  const handleManualRefresh = useCallback(async () => {
    lastVersionCheckRef.current = Date.now();
    const reloaded = await checkForNewAppBundle();
    if (reloaded) return;

    void loadDataset(true);
    const curId = selectedIdRef.current;
    const curStation = datasetRef.current?.stations.find((s) => s.statId === curId);
    if (curStation && curStation.hasLiveStatus !== false) {
      refreshSingleStation(curStation.statId);
    }
  }, [loadDataset, refreshSingleStation]);

  const handleSelectStation = useCallback(
    (station: NacsStationWithDistance) => {
      setSelectedId(station.statId);
      setMapContextPrompt(null);
      setMobileView('map');
      setCenterTarget((prev) => ({
        coords: { lat: station.lat, lng: station.lng },
        zoom: 15,
        seq: prev.seq + 1,
      }));

      if (station.hasLiveStatus === false) {
        stationReqSeqRef.current += 1;
        setStationLiveChecking(false);
        return;
      }
      refreshSingleStation(station.statId);
    },
    [refreshSingleStation],
  );

  const handleCloseStation = useCallback(() => {
    stationReqSeqRef.current += 1;
    setStationLiveChecking(false);
    setSelectedId(null);
    setMapContextPrompt(null);
  }, []);

  const requestRoute = useCallback(
    async (
      start: RoutePoint | null,
      goal: RoutePoint | null,
      waypoints: RoutePoint[],
      option: RouteOption,
    ) => {
      if (!start || !goal || !STATUS_API_BASE) return;
      maybeAutoRefreshVehicle();
      const seq = ++routeReqSeqRef.current;
      setRouteLoading(true);
      setRouteError(null);

      try {
        const params = new URLSearchParams({
          start: `${start.lng.toFixed(6)},${start.lat.toFixed(6)}`,
          goal: `${goal.lng.toFixed(6)},${goal.lat.toFixed(6)}`,
          compare: '1',
          option,
        });
        if (waypoints.length > 0) {
          params.set(
            'waypoints',
            waypoints.map((wp) => `${wp.lng.toFixed(6)},${wp.lat.toFixed(6)}`).join('|'),
          );
        }

        const res = await fetch(`${STATUS_API_BASE}/route?${params.toString()}`, {
          signal: AbortSignal.timeout(12000),
        });
        const payload = (await res.json()) as {
          ok?: boolean;
          error?: string;
          option?: RouteOption;
          alternatives?: ActiveRoute['alternatives'];
          summary?: RouteSummary;
          path?: [number, number][];
          sections?: RouteSection[];
          controlledRanges?: [number, number][];
        };

        if (routeReqSeqRef.current !== seq) return;

        if (!res.ok || !payload.ok || !payload.summary || !Array.isArray(payload.path)) {
          setActiveRoute(null);
          setRouteError(payload.error || '경로를 탐색하지 못했습니다.');
          return;
        }

        setActiveRoute({
          option: payload.option ?? option,
          alternatives: payload.alternatives,
          start,
          goal,
          waypoints,
          summary: payload.summary,
          path: payload.path,
          sections: Array.isArray(payload.sections) ? payload.sections : [],
          controlledRanges: Array.isArray(payload.controlledRanges)
            ? payload.controlledRanges
            : [],
        });
        setShowRecsManually(false);
        setMobileOnRouteCollapsed(false);
        setRouteError(null);
      } catch {
        if (routeReqSeqRef.current !== seq) return;
        setActiveRoute(null);
        setRouteError('경로 탐색 중 네트워크 오류가 발생했습니다.');
      } finally {
        if (routeReqSeqRef.current === seq) {
          setRouteLoading(false);
        }
      }
    },
    [maybeAutoRefreshVehicle],
  );

  const sharedLoadedRef = useRef(false);
  useEffect(() => {
    if (sharedLoadedRef.current) return;
    if (initialSharedRoute) {
      sharedLoadedRef.current = true;
      void requestRoute(
        initialSharedRoute.start,
        initialSharedRoute.goal,
        initialSharedRoute.waypoints,
        initialSharedRoute.option,
      );
      return;
    }
    if (!initialSharedRouteId || !STATUS_API_BASE) return;
    sharedLoadedRef.current = true;
    setRouteLoading(true);
    setRouteError(null);
    let completed = false;
    const controller = new AbortController();
    fetch(`${STATUS_API_BASE}/r/${encodeURIComponent(initialSharedRouteId)}?format=json`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const payload = (await res.json()) as {
          ok?: boolean;
          rs?: string;
          rsn?: string;
          rg?: string;
          rgn?: string;
          ro?: string;
          rw?: string[];
        };
        const parsed = payload.ok ? parseSharedRoutePayload(payload) : null;
        if (!parsed) throw new Error('Invalid shared route payload');
        if (controller.signal.aborted) return;
        completed = true;
        setRouteStart(parsed.start);
        setRouteGoal(parsed.goal);
        setRouteWaypoints(parsed.waypoints);
        setRouteOption(parsed.option);
        void requestRoute(parsed.start, parsed.goal, parsed.waypoints, parsed.option);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        completed = true;
        setRouteLoading(false);
        setRouteError('공유된 경로를 불러오지 못했습니다.');
      });
    return () => {
      if (!completed) sharedLoadedRef.current = false;
      controller.abort();
    };
  }, [initialSharedRoute, initialSharedRouteId, requestRoute]);

  const handleToggleRouteMode = useCallback(() => {
    if (routeModeOpen) {
      routeReqSeqRef.current += 1;
      recReqSeqRef.current += 1;
      setRouteLoading(false);
      setRecLoading(false);
      setRecommendations([]);
      setShowRecsManually(false);
      setRouteModeOpen(false);
      setPickTarget(null);
      setMapContextPrompt(null);
      setActiveRoute(null);
      setRouteWaypoints([]);
      setRouteError(null);
      return;
    }

    setRouteModeOpen(true);
    setMobileView('map');
    if (!routeStart && userLocation) {
      setRouteStart({
        lat: userLocation.lat,
        lng: userLocation.lng,
        label: '내 현재 위치',
      });
    }
  }, [routeModeOpen, routeStart, userLocation]);

  const requestRouteForNewEndpoints = useCallback(
    (start: RoutePoint | null, goal: RoutePoint | null) => {
      setRouteOption('traoptimal');
      if (start && goal && STATUS_API_BASE) {
        void requestRoute(start, goal, [], 'traoptimal');
        return;
      }

      routeReqSeqRef.current += 1;
      setRouteLoading(false);
      setRouteError(null);
      setActiveRoute(null);
    },
    [requestRoute],
  );

  const handleChangeStart = useCallback(
    (point: RoutePoint | null) => {
      setRouteStart(point);
      setRouteWaypoints([]);
      setRecommendations([]);
      setShowRecsManually(false);
      requestRouteForNewEndpoints(point, routeGoal);
    },
    [routeGoal, requestRouteForNewEndpoints],
  );

  const handleChangeGoal = useCallback(
    (point: RoutePoint | null) => {
      setRouteGoal(point);
      setRouteWaypoints([]);
      setRecommendations([]);
      setShowRecsManually(false);
      requestRouteForNewEndpoints(routeStart, point);
    },
    [routeStart, requestRouteForNewEndpoints],
  );

  const handleSwapRoutePoints = useCallback(() => {
    const nextStart = routeGoal;
    const nextGoal = routeStart;
    setRouteStart(nextStart);
    setRouteGoal(nextGoal);
    setRouteWaypoints([]);
    setRecommendations([]);
    setShowRecsManually(false);
    requestRouteForNewEndpoints(nextStart, nextGoal);
  }, [routeStart, routeGoal, requestRouteForNewEndpoints]);

  const handleRemoveWaypoint = useCallback(
    (index: number) => {
      const nextWaypoints = routeWaypoints.filter((_, i) => i !== index);
      setRouteWaypoints(nextWaypoints);
      if (routeStart && routeGoal) {
        void requestRoute(routeStart, routeGoal, nextWaypoints, routeOption);
      }
    },
    [routeWaypoints, routeStart, routeGoal, routeOption, requestRoute],
  );

  const handleChangeRouteOption = useCallback(
    (nextOption: RouteOption) => {
      if (routeLoading || nextOption === routeOption) return;
      setRouteOption(nextOption);
      const sameCoordinates = (a: RoutePoint, b: RoutePoint | null) =>
        a.lat === b?.lat && a.lng === b?.lng;
      if (activeRoute && routeStart && routeGoal &&
        sameCoordinates(activeRoute.start, routeStart) && sameCoordinates(activeRoute.goal, routeGoal) &&
        activeRoute.waypoints.length === routeWaypoints.length &&
        activeRoute.waypoints.every((point, index) => sameCoordinates(point, routeWaypoints[index]))) {
        const { alternatives = [], start, goal, waypoints, ...previous } = activeRoute;
        const next = alternatives.find(route => route.option === nextOption && route.summary);
        if (next) {
          setActiveRoute({
            ...next, start, goal, waypoints,
            alternatives: [...alternatives.filter(route => route !== next), previous],
          });
          setRouteError(null);
          return;
        }
      }
      if (routeStart && routeGoal) {
        void requestRoute(routeStart, routeGoal, routeWaypoints, nextOption);
      }
    },
    [activeRoute, routeLoading, routeOption, routeStart, routeGoal, routeWaypoints, requestRoute],
  );

  const handleClearRoute = useCallback(() => {
    routeReqSeqRef.current += 1;
    recReqSeqRef.current += 1;
    setRouteLoading(false);
    setRecLoading(false);
    setRecommendations([]);
    setShowRecsManually(false);
    setRouteError(null);
    setPickTarget(null);
    setMapContextPrompt(null);
    setActiveRoute(null);
    setRouteGoal(null);
    setRouteOption('traoptimal');
    setRouteWaypoints([]);
    setRouteStart(
      userLocation
        ? { lat: userLocation.lat, lng: userLocation.lng, label: '내 현재 위치' }
        : null,
    );
  }, [userLocation]);

  const handleMapPick = useCallback(
    (coords: Coordinates) => {
      const target = pickTarget;
      if (!target) return;
      setPickTarget(null);

      const initialPoint: RoutePoint = {
        lat: coords.lat,
        lng: coords.lng,
        label: '지도 선택 위치',
      };

      const nextStart = target === 'start' ? initialPoint : routeStart;
      const nextGoal = target === 'goal' ? initialPoint : routeGoal;
      if (target === 'start') setRouteStart(initialPoint);
      if (target === 'goal') setRouteGoal(initialPoint);
      setRouteWaypoints([]);
      setRecommendations([]);
      setShowRecsManually(false);

      requestRouteForNewEndpoints(nextStart, nextGoal);

      if (STATUS_API_BASE) {
        fetch(
          `${STATUS_API_BASE}/reverse-geocode?lat=${coords.lat.toFixed(6)}&lng=${coords.lng.toFixed(6)}`,
          { signal: AbortSignal.timeout(8000) },
        )
          .then(async (r) =>
            r.ok ? ((await r.json()) as { ok?: boolean; label?: string }) : null,
          )
          .then((payload) => {
            const label = payload?.ok ? payload.label?.trim() : '';
            if (!label) return;
            if (target === 'start') {
              setRouteStart((prev) =>
                prev && prev.lat === coords.lat && prev.lng === coords.lng
                  ? { ...prev, label }
                  : prev,
              );
            } else {
              setRouteGoal((prev) =>
                prev && prev.lat === coords.lat && prev.lng === coords.lng
                  ? { ...prev, label }
                  : prev,
              );
            }
          })
          .catch(() => {
            // Keep fallback label if reverse geocode fails.
          });
      }
    },
    [pickTarget, routeStart, routeGoal, requestRouteForNewEndpoints],
  );

  const handleMapContextSelect = useCallback(
    ({ coords, offset }: { coords: Coordinates; offset?: { x: number; y: number } }) => {
      setSelectedId(null);
      setPickTarget(null);
      const seq = ++contextGeocodeSeqRef.current;
      locationFold.setFolded(false);
      setMapContextPrompt({
        coords,
        offset,
        label: '',
        loadingLabel: Boolean(STATUS_API_BASE),
      });

      if (!STATUS_API_BASE) return;

      fetch(
        `${STATUS_API_BASE}/reverse-geocode?lat=${coords.lat.toFixed(6)}&lng=${coords.lng.toFixed(6)}`,
        { signal: AbortSignal.timeout(8000) },
      )
        .then(async (r) =>
          r.ok ? ((await r.json()) as { ok?: boolean; label?: string }) : null,
        )
        .then((payload) => {
          const label = payload?.ok ? payload.label?.trim() || '' : '';
          if (contextGeocodeSeqRef.current === seq) {
            setMapContextPrompt((prev) =>
              prev && prev.coords.lat === coords.lat && prev.coords.lng === coords.lng
                ? { ...prev, label: label || prev.label, loadingLabel: false }
                : prev,
            );
          }
          if (label) {
            setRouteStart((prev) =>
              prev &&
              prev.lat === coords.lat &&
              prev.lng === coords.lng &&
              prev.label === '지도 선택 위치'
                ? { ...prev, label }
                : prev,
            );
            setRouteGoal((prev) =>
              prev &&
              prev.lat === coords.lat &&
              prev.lng === coords.lng &&
              prev.label === '지도 선택 위치'
                ? { ...prev, label }
                : prev,
            );
          }
        })
        .catch(() => {
          if (contextGeocodeSeqRef.current === seq) {
            setMapContextPrompt((prev) => (prev ? { ...prev, loadingLabel: false } : prev));
          }
        });
    },
    [],
  );

  const handleConfirmMapContext = useCallback(
    (role: 'start' | 'goal') => {
      if (!mapContextPrompt) return;
      const chosenPoint: RoutePoint = {
        lat: mapContextPrompt.coords.lat,
        lng: mapContextPrompt.coords.lng,
        label: mapContextPrompt.label || '지도 선택 위치',
      };
      setMapContextPrompt(null);
      setRouteModeOpen(true);
      setMobileView('map');
      setPickTarget(null);

      let nextStart = role === 'start' ? chosenPoint : routeStart;
      const nextGoal = role === 'goal' ? chosenPoint : routeGoal;
      if (role === 'goal' && !nextStart && userLocation) {
        nextStart = {
          lat: userLocation.lat,
          lng: userLocation.lng,
          label: '내 현재 위치',
        };
        setRouteStart(nextStart);
      }
      if (role === 'start') setRouteStart(chosenPoint);
      if (role === 'goal') setRouteGoal(chosenPoint);
      setRouteWaypoints([]);
      setRecommendations([]);
      setShowRecsManually(false);

      requestRouteForNewEndpoints(nextStart, nextGoal);
    },
    [
      mapContextPrompt,
      routeStart,
      routeGoal,
      userLocation,
      requestRouteForNewEndpoints,
    ],
  );

  useEffect(() => {
    if (!mapContextPrompt) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMapContextPrompt(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [mapContextPrompt]);

  const [pendingWaypoint, setPendingWaypoint] = useState<{
    stationName: string;
    warning: NonNullable<ReturnType<typeof waypointRangeWarning>>;
    route: ActiveRoute | null;
    apply: () => void;
  } | null>(null);

  const confirmWaypoint = useCallback((
    station: NacsStationWithDistance,
    apply: () => void,
    route = activeRoute,
  ) => {
    const warning = route && rangeAdvice?.active ? waypointRangeWarning(station, route, rangeAdvice) : null;
    if (warning) {
      setPendingWaypoint({ stationName: station.statNm, warning, route: activeRoute, apply });
    } else {
      apply();
    }
  }, [activeRoute, rangeAdvice]);

  const handleToggleStationWaypoint = useCallback(
    (station: NacsStationWithDistance) => {
      const existingIdx = routeWaypoints.findIndex((wp) => wp.statId === station.statId);
      const applyWaypoints = (nextWaypoints: RoutePoint[]) => {
        setRouteWaypoints(nextWaypoints);
        if (routeStart && routeGoal) {
          void requestRoute(routeStart, routeGoal, nextWaypoints, routeOption);
        }
      };
      if (existingIdx >= 0) {
        applyWaypoints(routeWaypoints.filter((_, i) => i !== existingIdx));
        return;
      }
      if (routeWaypoints.length >= MAX_ROUTE_WAYPOINTS) return;
      confirmWaypoint(station, () => {
        applyWaypoints(insertWaypointInOrder(
          routeWaypoints,
          {
            lat: station.lat,
            lng: station.lng,
            label: station.statNm,
            statId: station.statId,
          },
          station.routeProgressKm,
          routeIndex,
        ));
      });
    },
    [routeWaypoints, routeStart, routeGoal, routeOption, routeIndex, requestRoute, confirmWaypoint],
  );

  const handleAcceptRecommendation = useCallback(
    (rec: RouteRecommendation) => {
      if (!routeStart || !routeGoal) return;
      const route = rec.previewRoute?.option === routeOption ? rec.previewRoute : activeRoute;
      confirmWaypoint(rec.station, () => {
        const wp: RoutePoint = {
          lat: rec.station.lat,
          lng: rec.station.lng,
          label: rec.station.statNm,
          statId: rec.station.statId,
        };
        const nextWaypoints = insertWaypointInOrder(
          routeWaypoints,
          wp,
          rec.station.routeProgressKm,
          routeIndex,
        );
        recReqSeqRef.current += 1;
        setRecLoading(false);
        setRouteWaypoints(nextWaypoints);
        setShowRecsManually(false);
        setRecommendations([]);
        setMobileView('map');

        if (rec.previewRoute && rec.previewRoute.option === routeOption) {
          setActiveRoute(rec.previewRoute);
          setRouteError(null);
        } else {
          void requestRoute(routeStart, routeGoal, nextWaypoints, routeOption);
        }
      }, route);
    },
    [routeStart, routeGoal, routeWaypoints, routeOption, routeIndex, requestRoute, activeRoute, confirmWaypoint],
  );

  const detourReachableKm = rangeAdvice?.active ? rangeAdvice.reachableKm : null;

  useEffect(() => {
    const shouldRecommend =
      routeModeOpen &&
      Boolean(activeRoute) &&
      Boolean(STATUS_API_BASE) &&
      routeWaypoints.length < MAX_ROUTE_WAYPOINTS &&
      (onRouteCount === 0 || showRecsManually);

    if (!shouldRecommend || !activeRoute) {
      recReqSeqRef.current += 1;
      setRecLoading(false);
      setRecommendations([]);
      return;
    }

    const topCandidates = detourCandidates.slice(0, 3);
    if (topCandidates.length === 0) {
      recReqSeqRef.current += 1;
      setRecLoading(false);
      setRecommendations([]);
      return;
    }

    const seq = ++recReqSeqRef.current;
    if (detourReachableKm !== null) setRecommendations([]);
    setRecLoading(true);
    const curIndex = buildRouteIndex(
      activeRoute.path,
      activeRoute.sections,
      activeRoute.controlledRanges,
    );

    Promise.allSettled(
      topCandidates.map(({ station, detourKm }) => fetchStationDetour(activeRoute, station, curIndex, detourKm)),
    ).then((settled) => {
      if (recReqSeqRef.current !== seq) return;
      const items = settled
        .filter((r): r is PromiseFulfilledResult<RouteRecommendation> => r.status === 'fulfilled')
        .map((r) => r.value)
        .filter((rec) => isDetourReachable(rec, detourReachableKm));

      setRecommendations(items);
      setRecLoading(false);
    });
  }, [routeModeOpen, activeRoute, routeWaypoints.length, onRouteCount, showRecsManually, detourCandidates, detourReachableKm]);

  const visibleDetours = useMemo(() => [
    ...verifiedDetours.filter((rec) => isDetourReachable(rec, detourReachableKm)),
    ...(onRouteCount === 0 || showRecsManually ? recommendations : []),
  ].sort((a, b) =>
    (a.extraDurationMs ?? Infinity) - (b.extraDurationMs ?? Infinity) ||
    (a.extraDistanceM ?? Infinity) - (b.extraDistanceM ?? Infinity) ||
    a.estimatedDetourKm - b.estimatedDetourKm,
  ).slice(0, 3), [verifiedDetours, detourReachableKm, onRouteCount, showRecsManually, recommendations]);
  const showDetourList = onRouteCount === 0 || showRecsManually || visibleDetours.length > 0;

  const handleSetStationAsGoal = useCallback(
    (station: NacsStationWithDistance) => {
      const nextGoal: RoutePoint = {
        lat: station.lat,
        lng: station.lng,
        label: station.statNm,
        statId: station.statId,
      };
      setRouteGoal(nextGoal);
      setRouteWaypoints([]);
      setRecommendations([]);
      setShowRecsManually(false);
      setRouteModeOpen(true);
      setPickTarget(null);
      const effectiveStart =
        routeStart ??
        (userLocation ? { lat: userLocation.lat, lng: userLocation.lng, label: '내 현재 위치' } : null);
      if (!routeStart && effectiveStart) {
        setRouteStart(effectiveStart);
      }
      requestRouteForNewEndpoints(effectiveStart, nextGoal);
    },
    [routeStart, userLocation, requestRouteForNewEndpoints],
  );

  useEffect(() => {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const leaveDelay = reduced ? 350 : 850;
    const goneDelay = reduced ? 500 : 1300;
    const t1 = window.setTimeout(() => setSplashPhase('leaving'), leaveDelay);
    const t2 = window.setTimeout(() => setSplashPhase('gone'), goneDelay);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, []);

  return (
    <div className={`app-shell explorer-ui ${darkMode ? 'dark-mode' : ''}`}>
      {splashPhase !== 'gone' && (
        <div
          className={`intro-splash ${splashPhase === 'leaving' ? 'is-leaving' : ''}`}
          onClick={() => setSplashPhase('leaving')}
          role="presentation"
        >
          <div className="intro-splash-content">
            <img
              src={`${import.meta.env.BASE_URL}icon-512.png?v=82`}
              alt=""
              className="intro-splash-logo"
              width={156}
              height={156}
            />
            <div className="intro-splash-title">CT NACS 충전맵</div>
          </div>
        </div>
      )}
      <header className="top-bar">
        <div className="brand">
          <img
            src={`${import.meta.env.BASE_URL}icon-192.png?v=82`}
            alt="CT-NACS-MAP 아이콘"
            className="brand-icon-img"
            width={34}
            height={34}
          />
          <div>
            <div className="brand-title-row">
              <h1>CT-NACS-MAP</h1>
              <a
                className="brand-ext-link"
                href="https://ct-studio.app/"
                target="_blank"
                rel="noreferrer"
              >
                정크박스
                <ExternalLink size={11} />
              </a>
            </div>
            <p className="brand-subtitle">
              GPS 기반 NACS(09·10) 전기차 충전소 지도 ·{' '}
              {dataset
                ? `${stationsWithDistance.length}/${dataset.totalStations}곳 (${formatUpdatedAt(dataset.statusUpdatedAt || dataset.updatedAt)} 기준)`
                : '불러오는 중'}
            </p>
          </div>
        </div>

        <div className="top-actions">
          <div className="top-actions-left">
            {!isStandalone && (installPromptEvent || isIosSafari) && (
              <button
                type="button"
                className="install-btn"
                onClick={() => void handleInstallClick()}
              >
                <Download size={15} />
                <span>앱 설치</span>
              </button>
            )}
            <button
              type="button"
              className={`gps-btn ${gpsStatus === 'ready' ? 'active' : ''}`}
              onClick={() => requestGps(true)}
              disabled={gpsStatus === 'locating'}
            >
              <Crosshair size={16} />
              <span>{gpsStatus === 'locating' ? '위치 확인중' : '내 위치'}</span>
            </button>
            <button
              type="button"
              className={`route-toggle-btn ${routeModeOpen ? 'active' : ''}`}
              onClick={handleToggleRouteMode}
              title="네이버 길찾기 경로 주변 충전소"
            >
              <Route size={15} />
              <span>경로</span>
            </button>
            <button
              type="button"
              className={`refresh-btn ${refreshingData ? 'spinning' : ''}`}
              onClick={() => void handleManualRefresh()}
              disabled={refreshingData}
              title="충전 상태 새로고침"
              aria-label="충전 상태 새로고침"
            >
              <RefreshCw size={15} />
            </button>
          </div>

          <button
            type="button"
            className="settings-btn"
            onClick={() => setShowTeslaModal(true)}
            title="설정 (다크 모드 · 테슬라 차량 연동)"
            aria-label="설정 열기"
          >
            <Settings size={15} />
            {vehicleState.enabled && <span className="settings-active-dot" aria-hidden="true" />}
          </button>
        </div>
      </header>

      <Presence>{(dataset?.isSample || showLocationNotice || dataError) && (
        <div className="notice-strip">
          {dataset?.isSample && (
            <div className="notice-pill sample">
              샘플 데이터 표시 중 — <code>ENVIROMENT_GOV</code> 동기화 후 마스터 워크플로를 실행하면
              전국 실데이터로 전환됩니다.
            </div>
          )}
          {showLocationNotice && (
            <div className={`notice-pill ${gpsPermission === 'denied' ? 'warn' : 'gps-request'}`}>
              <Crosshair size={14} />
              <span>
                {gpsError ||
                  '내 주변 NACS 충전소를 거리순으로 찾으려면 위치 정보 권한이 필요합니다.'}
              </span>
              <button
                type="button"
                className="gps-allow-btn"
                onClick={() => requestGps(true)}
              >
                {gpsPermission === 'denied' ? '위치 다시 요청' : '위치 권한 허용하기'}
              </button>
            </div>
          )}
          {dataError && (
            <div className="notice-pill error">
              {dataError}{' '}
              <button type="button" onClick={() => void loadDataset()}>
                <RefreshCw size={12} /> 다시 시도
              </button>
            </div>
          )}
        </div>
      )}</Presence>

      <main className={`main-layout ${listCollapsed ? 'map-wide' : ''}`}>
        {listCollapsed && (
          <button className="explorer-reopen" onClick={() => setListCollapsed(false)}>
            <PanelLeftOpen size={18} /> 충전소 목록
          </button>
        )}
        <aside className={`sidebar ${mobileView === 'list' ? 'mobile-visible' : ''}`}>
          <div className="search-filter-box">
              <div className="explorer-heading">
                <h2>충전소 찾기</h2>
                <button className="explorer-fold" aria-label="목록 접고 지도 넓게 보기"
                  onClick={() => {
                    if (window.matchMedia('(max-width: 820px)').matches) setMobileView('map');
                    else setListCollapsed(true);
                  }}><PanelLeftClose size={18} /></button>
              </div>
            <label className="search-input-wrap">
              <Search size={16} />
              <input
                type="search"
                value={filters.query}
                onChange={(e) => setFilters((prev) => ({ ...prev, query: e.target.value }))}
                placeholder="충전소명, 주소, 운영사 검색"
              />
            </label>

            <div className="explorer-tools">
              <button type="button" aria-expanded={filtersExpanded}
                onClick={() => setFiltersExpanded(!filtersExpanded)}>
                <SlidersHorizontal size={16} /> {filtersExpanded ? '필터 접기' : '필터 열기'}
              </button>
              {hasFilter && <button type="button"
                onClick={() => setFilters({ ...DEFAULT_FILTERS, query: filters.query })}>필터 초기화</button>}
            </div>

            <Presence fold>{filtersExpanded && (
              <div className="filter-options">
                <div className="chip-row">
                  {(
                    [
                      { id: 'all', label: '전체 NACS' },
                      { id: '09', label: 'NACS 전용(09)' },
                      { id: '10', label: 'DC콤보+NACS(10)' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      className={`chip ${filters.type === opt.id ? 'selected' : ''}`}
                      onClick={() => setFilters((prev) => ({ ...prev, type: opt.id }))}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                <div className="chip-row">
                  <button
                    type="button"
                    className={`chip chip-tesla ${filters.onlySupercharger ? 'selected' : ''}`}
                    onClick={() =>
                      setFilters((prev) => ({
                        ...prev,
                        onlySupercharger: !prev.onlySupercharger,
                        excludeSupercharger: false,
                      }))
                    }
                  >
                    슈퍼차저만
                  </button>
                  <button
                    type="button"
                    className={`chip ${filters.excludeSupercharger ? 'selected' : ''}`}
                    onClick={() =>
                      setFilters((prev) => ({
                        ...prev,
                        excludeSupercharger: !prev.excludeSupercharger,
                        onlySupercharger: false,
                      }))
                    }
                  >
                    슈퍼차저 제외
                  </button>
                  <button
                    type="button"
                    className={`chip ${filters.onlyAvailable ? 'selected' : ''}`}
                    onClick={() =>
                      setFilters((prev) => ({ ...prev, onlyAvailable: !prev.onlyAvailable }))
                    }
                  >
                    충전대기만
                  </button>
                  <button
                    type="button"
                    className={`chip ${filters.onlyFreeParking ? 'selected' : ''}`}
                    onClick={() =>
                      setFilters((prev) => ({ ...prev, onlyFreeParking: !prev.onlyFreeParking }))
                    }
                  >
                    무료주차
                  </button>
                  <button
                    type="button"
                    className={`chip ${filters.onlyPublic ? 'selected' : ''}`}
                    onClick={() => setFilters((prev) => ({ ...prev, onlyPublic: !prev.onlyPublic }))}
                  >
                    외부인 개방
                  </button>

                </div>
              </div>
            )}</Presence>
          </div>

          <div className="explorer-results">검색 결과 <strong>{stationsWithDistance.length}곳</strong></div>
          <div className="station-list">
            {loadingData ? (
              <div className="empty-state">충전소 데이터를 불러오는 중입니다...</div>
            ) : stationsWithDistance.length === 0 ? (
              <div className="empty-state">조건에 맞는 NACS 충전소가 없습니다.</div>
            ) : (
              stationsWithDistance.map((station) => {
                const isSelected = station.statId === selectedId;
                const isRecommendedPick = station.statId === recommendedOnRouteStationId;
                const dist = formatDistance(station.distanceKm);
                const isTesla = isTeslaStation(station);
                return (
                  <button
                    key={station.statId}
                    type="button"
                    className={`station-card ${isSelected ? 'selected' : ''}`}
                    onClick={() => handleSelectStation(station)}
                  >
                    <div className="station-card-top">
                      <span className="station-card-name">
                        <Zap className="explorer-pin" size={19} aria-hidden="true" />
                        {isTesla ? (
                          <span className="operator-tag tesla" title="테슬라코리아">
                            <TeslaEmblem />
                            <span>테슬라</span>
                          </span>
                        ) : (
                          <span className="operator-tag" title={station.busiNm}>
                            {getOperatorShortName(station)}
                          </span>
                        )}
                        <StationBadge station={station} />{station.statNm}
                        {isRecommendedPick && <span className="onroute-pick-badge">추천</span>}
                      </span>
                      {activeRoute && station.routeProgressKm != null ? (
                        <span className="station-card-route-meta">
                          <span>출발 후 {formatDistance(station.routeProgressKm)}</span>
                          {station.isRouteWaypoint ? (
                            <small className="wp-tag">경유지</small>
                          ) : station.isOnRoute ? (
                            <small className="onroute-tag">경로상</small>
                          ) : (
                            station.routeOffsetKm != null && (
                              <small>경로에서 {formatDistance(station.routeOffsetKm)}</small>
                            )
                          )}
                        </span>
                      ) : (
                        dist && <span className="station-card-dist">{dist}</span>
                      )}
                    </div>
                    <div className="station-card-addr">{station.addr}</div>
                    <div className="station-card-bottom">
                      {!hasAvailabilityCount(station) ? (
                        <span className="station-card-avail sc">
                          {station.totalCount}기<AddedBadge station={station} />
                        </span>
                      ) : (
                        <span
                          className={`station-card-avail ${
                            station.availableCount > 0 ? 'ok' : 'none'
                          }`}
                        >
                          대기 {station.availableCount}/{station.totalCount}<AddedBadge station={station} />
                        </span>
                      )}
                      <span className="station-card-meta">
                        {station.maxOutput > 0 ? `${station.maxOutput}kW · ` : ''}
                        {station.busiNm}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        <section
          ref={mapStageRef}
          className={`map-stage ${mobileView === 'map' ? 'mobile-visible' : ''}`}
        >
          <NaverMap
            stations={mapStations}
            selectedStation={selectedStation}
            userLocation={userLocation}
            centerTarget={centerTarget}
            isVisible={mobileView === 'map'}
            darkMode={darkMode}
            onSelectStation={handleSelectStation}
            onMapClick={handleCloseStation}
            estimatedZeroKm={rangeAdvice?.active ? rangeAdvice.estRangeKm : null}
            reachableKm={rangeAdvice?.active ? rangeAdvice.reachableKm : null}
            activeRoute={activeRoute}
            onSelectRouteOption={routeLoading ? undefined : handleChangeRouteOption}
            routeStart={routeModeOpen ? routeStart : null}
            routeGoal={routeModeOpen ? routeGoal : null}
            routeWaypoints={routeModeOpen ? routeWaypoints : []}
            recommendedStations={routeModeOpen ? visibleDetours : []}
            recommendedOnRouteStationId={recommendedOnRouteStationId}
            contextPin={mapContextPrompt ? mapContextPrompt.coords : null}
            pickTarget={routeModeOpen ? pickTarget : null}
            onMapPick={handleMapPick}
            onMapContextSelect={handleMapContextSelect}
            onAcceptRecommendation={handleAcceptRecommendation}
          />

          <Presence>{routeModeOpen && (
            <RoutePanel
              startPoint={routeStart}
              goalPoint={routeGoal}
              waypoints={routeWaypoints}
              routeOption={routeOption}
              showAllStationsWithRoute={showAllStationsWithRoute}
              activeRoute={activeRoute}
              routeLoading={routeLoading}
              routeError={routeError}
              onRouteCount={onRouteCount}
              recommendations={visibleDetours}
              recLoading={recLoading}
              showRecsManually={showRecsManually}
              showDetourList={showDetourList}
              rangeAdvice={rangeAdvice}
              vehicleBatteryLevel={vehicleState.batteryLevel}
              canRefreshVehicle={Boolean(STATUS_API_BASE && teslaSessionId && vehicleState.vin)}
              vehicleRefreshing={vehicleRefreshing}
              vehicleRefreshNote={vehicleRefreshNote}
              onRefreshVehicle={() => void handleQuickRefreshVehicle()}
              pickTarget={pickTarget}
              userLocation={userLocation}
              stations={dataset?.stations ?? []}
              apiBase={STATUS_API_BASE}
              onChangeStart={handleChangeStart}
              onChangeGoal={handleChangeGoal}
              onSwapPoints={handleSwapRoutePoints}
              onRemoveWaypoint={handleRemoveWaypoint}
              onSetPickTarget={setPickTarget}
              onChangeOption={handleChangeRouteOption}
              onToggleShowAllStations={() => setShowAllStationsWithRoute((prev) => !prev)}
              onToggleShowRecs={() => {
                if (!showRecsManually) setMobileOnRouteCollapsed(false);
                setShowRecsManually(!showRecsManually);
              }}
              onAcceptRecommendation={handleAcceptRecommendation}
              onSearchRoute={() => {
                if (routeStart && routeGoal) {
                  void requestRoute(routeStart, routeGoal, routeWaypoints, routeOption);
                }
              }}
              onClearRoute={handleClearRoute}
              onClose={handleToggleRouteMode}
            />
          )}</Presence>

          <Presence>{routeModeOpen && pickTarget && (
            <div className="route-pick-banner" role="status">
              <span>
                지도에서{' '}
                <strong>{pickTarget === 'start' ? '출발지' : '도착지'}</strong> 위치를
                클릭(탭)하세요
              </span>
              <button type="button" onClick={() => setPickTarget(null)}>
                취소
              </button>
            </div>
          )}</Presence>

          <Presence>{mapContextPrompt && (
            <div
              className="route-context-menu"
              role="dialog"
              aria-label="이 위치 지정"
              style={(() => {
                const offset = mapContextPrompt.offset;
                const stageEl = mapStageRef.current;
                if (
                  !offset ||
                  !stageEl ||
                  (typeof window !== 'undefined' && window.innerWidth <= 820)
                ) {
                  return undefined;
                }
                const rect = stageEl.getBoundingClientRect();
                const left = Math.min(Math.max(12, offset.x + 8), Math.max(12, rect.width - 262));
                const top = Math.min(Math.max(12, offset.y + 8), Math.max(12, rect.height - 165));
                return { left: `${left}px`, top: `${top}px` };
              })()}
            >
              <div className="route-context-header">
                <span className="route-context-title">
                  <MapPin size={13} />
                  <strong>이 위치를 어디로 지정할까요?</strong>
                </span>
                <FoldButton fold={locationFold} title="위치 지정" />
                <button
                  type="button"
                  className="route-context-close"
                  onClick={() => setMapContextPrompt(null)}
                  aria-label="선택 닫기"
                >
                  <X size={14} />
                </button>
              </div>
              <FoldBody fold={locationFold}>
                <div className="route-context-addr">
                  {mapContextPrompt.loadingLabel
                    ? '주소 확인 중...'
                    : mapContextPrompt.label || '선택한 위치'}
                </div>
                <div className="route-context-actions">
                  <button
                    type="button"
                    className="route-context-btn start"
                    onClick={() => handleConfirmMapContext('start')}
                  >
                    출발지로 지정
                  </button>
                  <button
                    type="button"
                    className="route-context-btn goal"
                    onClick={() => handleConfirmMapContext('goal')}
                  >
                    도착지로 지정
                  </button>
                </div>
              </FoldBody>
            </div>
          )}</Presence>

          <Presence>{routeModeOpen &&
            activeRoute &&
            (onRouteStations.length > 0 || showDetourList) &&
            !selectedStation &&
            !pickTarget &&
            !mapContextPrompt && (
              <section
                className={`mobile-onroute-sheet ${mobileOnRouteCollapsed ? 'is-collapsed' : ''}`}
                aria-label="경로 충전소 목록"
              >
                <div className="mobile-onroute-header">
                  <div className="mobile-onroute-title">
                    <strong>경로상 {onRouteStations.length}곳</strong>
                    {showDetourList && <span className="mobile-detour-count">경로 외 {visibleDetours.length}곳</span>}
                    <span className="mobile-onroute-wp-count">
                      경유 {routeWaypoints.length}/{MAX_ROUTE_WAYPOINTS}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="mobile-onroute-toggle"
                    aria-expanded={!mobileOnRouteCollapsed}
                    onClick={() => setMobileOnRouteCollapsed((prev) => !prev)}
                  >
                    {mobileOnRouteCollapsed ? (
                      <>
                        <ChevronUp size={13} /> 펼치기
                      </>
                    ) : (
                      <>
                        <ChevronDown size={13} /> 접기
                      </>
                    )}
                  </button>
                </div>

                <Presence fold>{!mobileOnRouteCollapsed && (
                  <div className="mobile-onroute-list">
                    <Presence fold>{showDetourList && (
                      <RouteDetourList
                        onRouteCount={onRouteCount}
                        recommendations={visibleDetours}
                        recLoading={recLoading}
                        onAcceptRecommendation={handleAcceptRecommendation}
                      />
                    )}</Presence>
                    {onRouteStations.map((station) => {
                      const isTesla = isTeslaStation(station);
                      const isWp = routeWaypoints.some((wp) => wp.statId === station.statId);
                      const isRecommendedPick = station.statId === recommendedOnRouteStationId;
                      const wpFull = routeWaypoints.length >= MAX_ROUTE_WAYPOINTS;
                      const noLive = !hasAvailabilityCount(station);
                      const statusClass = noLive
                        ? 'sc'
                        : station.availableCount > 0
                          ? 'ok'
                          : station.chargingCount > 0
                            ? 'charging'
                            : 'offline';
                      const statusLabel = noLive
                        ? '슈퍼차저'
                        : station.availableCount > 0
                          ? '충전가능'
                          : station.chargingCount > 0
                            ? '충전중'
                            : '이용불가';
                      const seatsLabel = noLive
                        ? `${station.totalCount}기`
                        : `여유 ${station.availableCount}/${station.totalCount}자리`;

                      return (
                        <div
                          key={station.statId}
                          className={`mobile-onroute-item ${isWp ? 'is-waypoint' : ''}`}
                        >
                          <button
                            type="button"
                            className="mobile-onroute-main"
                            onClick={() => handleSelectStation(station)}
                          >
                            <div className="mobile-onroute-name-row">
                              {isTesla ? (
                                <span className="operator-tag tesla">
                                  <TeslaEmblem />
                                  <span>테슬라</span>
                                </span>
                              ) : (
                                <span className="operator-tag">{getOperatorShortName(station)}</span>
                              )}
                              <span className="mobile-onroute-name"><StationBadge station={station} />{station.statNm}</span>
                              {isRecommendedPick && <span className="onroute-pick-badge">추천</span>}
                              {station.routeProgressKm != null && (
                                <span className="mobile-onroute-prog">
                                  {formatDistance(station.routeProgressKm)}
                                </span>
                              )}
                            </div>
                            <div className="mobile-onroute-status-row">
                              <span className={`mobile-onroute-status ${statusClass}`}>
                                {statusLabel}
                              </span>
                              <span className="mobile-onroute-seats">{seatsLabel}<AddedBadge station={station} /></span>
                            </div>
                          </button>
                          <button
                            type="button"
                            className={`mobile-onroute-wp-btn ${isWp ? 'is-active' : ''}`}
                            data-range-warning={!isWp && !wpFull ? routeWarnings.get(station.statId) ?? undefined : undefined}
                            disabled={!isWp && wpFull}
                            onClick={() => handleToggleStationWaypoint(station)}
                          >
                            {isWp ? '경유중 ×' : wpFull ? '최대 3' : '경유'}
                          </button>
                        </div>
                      );
                    })}

                  </div>
                )}</Presence>
              </section>
            )}</Presence>

          <Presence>{selectedStation && (
            <StationDetail
              key={selectedStation.statId}
              station={selectedStation}
              statusUpdatedAt={dataset?.statusUpdatedAt || dataset?.updatedAt}
              liveChecking={stationLiveChecking}
              liveCheckedAt={stationLiveCheckedAt[selectedStation.statId]}
              onClose={handleCloseStation}
              routeModeOpen={routeModeOpen}
              isWaypoint={routeWaypoints.some((wp) => wp.statId === selectedStation.statId)}
              canAddWaypoint={routeWaypoints.length < MAX_ROUTE_WAYPOINTS}
              waypointRangeWarning={routeWarnings.get(selectedStation.statId) ?? undefined}
              onToggleWaypoint={handleToggleStationWaypoint}
              onSetAsGoal={handleSetStationAsGoal}
            />
          )}</Presence>
        </section>
      </main>
      <nav className="explorer-dock" aria-label="탐색 메뉴">
        <button aria-pressed={mobileView === 'map' && !routeModeOpen}
          onClick={() => setMobileView('map')}><MapIcon />지도</button>
        <button aria-pressed={mobileView === 'list'}
          onClick={() => setMobileView('list')}><List />충전소 목록</button>
        <button aria-pressed={routeModeOpen && mobileView === 'map'}
          onClick={() => { setMobileView('map'); if (!routeModeOpen || mobileView === 'map') handleToggleRouteMode(); }}>
          <Route />경로 탐색</button>
      </nav>

      <Presence>{analyticsConsent === 'unset' && (
        <aside
          className="consent-banner no-footer"
          role="region"
          aria-label="쿠키 및 방문 통계 동의"
        >
          <div className="consent-fold-header">
            <strong>쿠키 및 방문 통계(Google Analytics) 안내</strong>
            <FoldButton fold={consentFold} title="통계 동의 안내" />
          </div>
          <FoldBody fold={consentFold}>
            <div className="consent-banner-text">
              <span>
                서비스 개선을 위해 쿠키 기반 익명 방문 통계를 사용합니다. GPS 위치 정보는 브라우저
                내에서만 사용되며 외부 서버로 전송되지 않습니다.
              </span>
            </div>
            <div className="consent-actions">
              <button
                type="button"
                className="consent-btn-decline"
                onClick={handleDeclineAnalytics}
              >
                거부
              </button>
              <button
                type="button"
                className="consent-btn-accept"
                onClick={handleAcceptAnalytics}
              >
                동의
              </button>
            </div>
          </FoldBody>
        </aside>
      )}</Presence>

      <Presence>{showIosInstallGuide && (
        <div
          className="disclaimer-modal-backdrop" data-minimized={installFold.folded}
          role="dialog"
          aria-modal={!installFold.folded}
          aria-labelledby="ios-install-modal-title"
          onClick={() => setShowIosInstallGuide(false)}
        >
          <div className="disclaimer-modal" onClick={(e) => e.stopPropagation()}>
            <div className="disclaimer-modal-header">
              <h2 id="ios-install-modal-title">아이폰·아이패드 홈 화면에 추가</h2>
              <FoldButton fold={installFold} title="설치 안내" />
              <button
                type="button"
                className="icon-close-btn"
                onClick={() => setShowIosInstallGuide(false)}
                aria-label="설치 안내 닫기"
              >
                <X size={18} />
              </button>
            </div>
            <FoldBody fold={installFold}>
              <ul>
                <li>
                  1. Safari 또는 Chrome의 <strong>공유 버튼(□↑)</strong>을 누릅니다.
                </li>
                <li>
                  2. 메뉴를 아래로 내려 <strong>홈 화면에 추가</strong>를 선택합니다.
                </li>
                <li>
                  3. 오른쪽 상단 <strong>추가</strong>를 누르면 바탕화면에 앱 아이콘이 생성됩니다.
                </li>
              </ul>
            </FoldBody>
          </div>
        </div>
      )}</Presence>

      <Presence>{pendingWaypoint && (
        <WaypointWarningToast
          stationName={pendingWaypoint.stationName}
          band={pendingWaypoint.warning.band}
          message={pendingWaypoint.warning.message}
          onCancel={() => setPendingWaypoint(null)}
          onConfirm={() => {
            setPendingWaypoint(null);
            if (pendingWaypoint.route === activeRoute) pendingWaypoint.apply();
          }}
        />
      )}</Presence>

      <Presence>{showTeslaModal && (
        <TeslaLinkModal
          apiBase={STATUS_API_BASE}
          darkMode={darkMode}
          vehicleState={vehicleState}
          vehicleRefreshing={vehicleRefreshing}
          teslaSessionId={teslaSessionId}
          oauthNotice={teslaOAuthNotice}
          onChangeDarkMode={setDarkMode}
          onChangeVehicleState={setVehicleState}
          onClearSession={clearTeslaSession}
          onClose={() => {
            setShowTeslaModal(false);
            setTeslaOAuthNotice(null);
          }}
        >
          <details className="settings-legal">
            <summary>법적 고지 및 면책 조항</summary>
            <ul>
              <li>
                <strong>비공식·독립 운영:</strong> 본 웹앱(CT-NACS-MAP)은 개인이 운영하는 비공식
                서비스이며, <strong>Tesla, Inc.</strong> 및 <strong>테슬라코리아(주)</strong>와
                제휴·후원·승인·연대 관계가 전혀 없습니다.
              </li>
              <li>
                <strong>상표권 안내:</strong> 본 서비스 내에 표시되는 Tesla, Supercharger 명칭 및
                심볼은 해당 권리자의 상표이며, 이용자에게 충전 규격 및 운영기관(한국환경공단 코드{' '}
                <code>TE</code> 등)을 식별·안내하기 위한 정보 제공 목적으로만 사용됩니다.
              </li>
              <li>
                <strong>데이터 정확성 및 면책:</strong> 충전소 위치·이용가능 여부·요금·출입제한
                정보는 한국환경공단 공공데이터(Open API)를 주기적으로 수집해 제공하므로 실제 현장
                상태와 다를 수 있습니다. 본 사이트의 정보 이용 또는 이용 불가로 인해 발생하는 직·간접적
                손해에 대해 제작자 및 운영자는 어떠한 법적 책임도 부담하지 않습니다.
              </li>
              <li>
                <strong>개인정보·위치정보 및 Google Analytics 안내:</strong> 사용자의 GPS 좌표는
                브라우저 내에서 거리 계산에만 쓰이며 서버로 전송·저장되지 않습니다. Google Analytics
                방문 통계 쿠키는 이용자가 동의한 경우에만 동작하며 언제든 변경할 수 있습니다. (현재
                상태:{' '}
                <strong>
                  {analyticsConsent === 'accepted'
                    ? '동의함'
                    : analyticsConsent === 'declined'
                      ? '거부함'
                      : '미선택'}
                </strong>
                )
                <div className="consent-modal-controls">
                  <button
                    type="button"
                    className={`consent-btn-accept ${
                      analyticsConsent === 'accepted' ? 'is-current' : ''
                    }`}
                    onClick={handleAcceptAnalytics}
                  >
                    통계 수집 동의
                  </button>
                  <button
                    type="button"
                    className={`consent-btn-decline ${
                      analyticsConsent === 'declined' ? 'is-current' : ''
                    }`}
                    onClick={handleDeclineAnalytics}
                  >
                    통계 수집 거부
                  </button>
                </div>
              </li>
            </ul>
          </details>
        </TeslaLinkModal>
      )}</Presence>
    </div>
  );
}

export default App;
