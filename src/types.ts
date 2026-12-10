export interface NacsCharger {
  chgerId: string;
  chgerType: string;
  stat: string;
  statUpdDt: string;
  lastTsdt?: string;
  lastTedt?: string;
  nowTsdt?: string;
  output: number;
  method: string;
}

export interface NacsStation {
  statId: string;
  statNm: string;
  addr: string;
  addrDetail?: string;
  location: string;
  floorLabel?: string;
  lat: number;
  lng: number;
  useTime: string;
  busiId?: string;
  busiNm: string;
  busiCall: string;
  parkingFree: string;
  limitYn: string;
  limitDetail: string;
  note: string;
  zcode: string;
  maxOutput: number;
  hasPureNacs: boolean;
  hasComboNacs: boolean;
  availableCount: number;
  chargingCount: number;
  totalCount: number;
  dataSource?: 'evcharger' | 'supercharge.info';
  hasLiveStatus?: boolean;
  otherEVs?: boolean;
  stallSummary?: string;
  chargers: NacsCharger[];
}

export interface NacsStationWithDistance extends NacsStation {
  distanceKm: number | null;
  routeOffsetKm?: number | null;
  routeProgressKm?: number | null;
  isOnRoute?: boolean;
  isRouteWaypoint?: boolean;
}

export interface RouteRecommendation {
  station: NacsStationWithDistance;
  estimatedDetourKm: number;
  extraDistanceM: number | null;
  extraDurationMs: number | null;
  previewRoute: ActiveRoute | null;
}

export type SafetyMarginPct = 5 | 10 | 15 | 20;

export interface VehicleChargeState {
  enabled: boolean;
  source: 'tesla';
  vehicleName?: string;
  vin?: string;
  batteryLevel: number;
  estRangeKm: number;
  ratedRangeKm?: number;
  chargingState?: string;
  chargeLimitSoc?: number;
  safetyMarginPct: SafetyMarginPct;
  fetchedAt?: string;
}

export interface OnRouteRangeAdvice {
  active: boolean;
  needsCharge: boolean;
  estRangeKm: number;
  safetyMarginPct: number;
  reachableKm: number;
  routeKm: number;
  arrivalRangeKm: number;
  arrivalSocPct: number;
  recommendedStationId: string | null;
  recommendedStationName: string | null;
  arrivalAtRecommendedKm: number | null;
  arrivalAtRecommendedSocPct: number | null;
  unreachableWarning: boolean;
}

export interface TeslaVehicleSummary {
  id: string;
  vin: string;
  displayName: string;
  state: string;
}

export interface TeslaConfigInfo {
  configured: boolean;
  publicKeyConfigured: boolean;
  redirectUri: string;
  publicKeyUrl: string;
  regionBase: string;
}

export type RouteOption = 'traoptimal' | 'trafast' | 'tracomfort' | 'traavoidtoll' | 'traavoidcaronly';

export interface RoutePoint {
  lat: number;
  lng: number;
  label: string;
  statId?: string;
}

export interface RouteSummary {
  distance: number;
  duration: number;
  tollFare: number;
  bbox?: [[number, number], [number, number]];
}

export interface RouteSection {
  pointIndex: number;
  pointCount: number;
  name: string;
}

export interface RouteVariant {
  option: RouteOption;
  path: [number, number][];
  sections?: RouteSection[];
  controlledRanges?: [number, number][];
  summary: RouteSummary;
}

export interface ActiveRoute extends RouteVariant {
  start: RoutePoint;
  goal: RoutePoint;
  waypoints: RoutePoint[];
  alternatives?: RouteVariant[];
}


export type MapPickTarget = 'start' | 'goal' | null;

export interface NacsDataset {
  updatedAt: string;
  statusUpdatedAt?: string;
  isSample: boolean;
  source: string;
  totalStations: number;
  totalChargers: number;
  stations: NacsStation[];
}

export type NacsTypeFilter = 'all' | '09' | '10';

export interface FilterState {
  query: string;
  type: NacsTypeFilter;
  onlySupercharger: boolean;
  excludeSupercharger: boolean;
  onlyAvailable: boolean;
  onlyFreeParking: boolean;
  onlyPublic: boolean;
}

export interface Coordinates {
  lat: number;
  lng: number;
}

declare global {
  interface Window {
    naver?: {
      maps: {
        LatLng: new (lat: number, lng: number) => unknown;
        LatLngBounds: new (sw: unknown, ne: unknown) => {
          extend: (latLng: unknown) => void;
        };
        Point: new (x: number, y: number) => { x: number; y: number };
        Map: new (
          el: HTMLElement,
          options: {
            center: unknown;
            zoom: number;
            minZoom?: number;
            maxZoom?: number;
            zoomControl?: boolean;
            zoomControlOptions?: { position?: unknown };
            mapDataControl?: boolean;
            scaleControl?: boolean;
          },
        ) => NaverMapInstance;
        Marker: new (options: {
          position: unknown;
          map: NaverMapInstance;
          title?: string;
          zIndex?: number;
          clickable?: boolean;
          icon?: {
            content: string | HTMLElement;
            anchor?: unknown;
          };
        }) => NaverMarkerInstance;
        Polyline: new (options: {
          map: NaverMapInstance;
          path: unknown[];
          strokeColor?: string;
          strokeWeight?: number;
          clickable?: boolean;
          strokeOpacity?: number;
          strokeLineCap?: string;
          strokeLineJoin?: string;
          zIndex?: number;
        }) => NaverPolylineInstance;
        Event: {
          addListener: (
            target: unknown,
            eventName: string,
            handler: (event?: {
              coord?: { lat: () => number; lng: () => number };
              offset?: { x: number; y: number };
              domEvent?: { preventDefault?: () => void };
              pointerEvent?: { preventDefault?: () => void };
            }) => void,
          ) => void;
          clearInstanceListeners: (target: unknown) => void;
          trigger?: (target: unknown, eventName: string) => void;
        };
        Position?: {
          TOP_RIGHT?: unknown;
        };
      };
    };
    navermap_authFailure?: () => void;
  }
}

export interface NaverMapInstance {
  panTo: (latLng: unknown, options?: { duration?: number }) => void;
  morph?: (latLng: unknown, zoom?: number, options?: { duration?: number }) => void;
  fitBounds?: (
    bounds: unknown,
    margin?: { top?: number; right?: number; bottom?: number; left?: number },
  ) => void;
  setCenter: (latLng: unknown) => void;
  setZoom: (zoom: number, effect?: boolean) => void;
  getZoom?: () => number;
  getCenter: () => { lat: () => number; lng: () => number };
  getPanes?: () => Record<string, HTMLElement | undefined>;
  getProjection?: () => {
    fromOffsetToCoord: (point: { x: number; y: number }) => { lat: () => number; lng: () => number };
  };
  destroy?: () => void;
}

export interface NaverMarkerInstance {
  setMap: (map: NaverMapInstance | null) => void;
}

export interface NaverPolylineInstance {
  setMap: (map: NaverMapInstance | null) => void;
}
