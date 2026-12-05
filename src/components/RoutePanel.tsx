import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpDown,
  ChevronDown,
  ChevronUp,
  Crosshair,
  Loader2,
  MapPin,
  Navigation,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import type {
  ActiveRoute,
  Coordinates,
  MapPickTarget,
  NacsStation,
  RouteOption,
  RoutePoint,
} from '../types';
import { formatDurationMs, formatRouteDistanceM, formatWon } from '../utils/route';

interface RoutePanelProps {
  startPoint: RoutePoint | null;
  goalPoint: RoutePoint | null;
  waypoints: RoutePoint[];
  routeOption: RouteOption;
  corridorKm: number;
  onlyAlongRoute: boolean;
  activeRoute: ActiveRoute | null;
  routeLoading: boolean;
  routeError: string | null;
  matchedCount: number;
  pickTarget: MapPickTarget;
  userLocation: Coordinates | null;
  stations: NacsStation[];
  apiBase: string;
  onChangeStart: (point: RoutePoint | null) => void;
  onChangeGoal: (point: RoutePoint | null) => void;
  onSwapPoints: () => void;
  onRemoveWaypoint: (index: number) => void;
  onSetPickTarget: (target: MapPickTarget) => void;
  onChangeOption: (option: RouteOption) => void;
  onChangeCorridor: (km: number) => void;
  onToggleOnlyAlongRoute: () => void;
  onSearchRoute: () => void;
  onClearRoute: () => void;
  onClose: () => void;
}

interface SearchCandidate {
  id: string;
  kind: 'address' | 'station';
  label: string;
  sublabel?: string;
  lat: number;
  lng: number;
  statId?: string;
}

const ROUTE_OPTION_LABELS: Array<{ id: RouteOption; label: string }> = [
  { id: 'traoptimal', label: '추천' },
  { id: 'trafast', label: '빠른길' },
  { id: 'traavoidtoll', label: '무료우선' },
];

const CORRIDOR_OPTIONS = [1, 3, 5, 10];

interface PointFieldProps {
  role: 'start' | 'goal';
  badgeLabel: string;
  placeholder: string;
  point: RoutePoint | null;
  isPicking: boolean;
  canUseMyLocation: boolean;
  stations: NacsStation[];
  apiBase: string;
  onSelectPoint: (point: RoutePoint) => void;
  onUseMyLocation?: () => void;
  onTogglePick: () => void;
}

function PointField({
  role,
  badgeLabel,
  placeholder,
  point,
  isPicking,
  canUseMyLocation,
  stations,
  apiBase,
  onSelectPoint,
  onUseMyLocation,
  onTogglePick,
}: PointFieldProps) {
  const [text, setText] = useState(point?.label ?? '');
  const [focused, setFocused] = useState(false);
  const [searching, setSearching] = useState(false);
  const [remoteResults, setRemoteResults] = useState<SearchCandidate[]>([]);
  const [searchNotice, setSearchNotice] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setText(point?.label ?? '');
    setRemoteResults([]);
    setSearchNotice(null);
  }, [point?.label, point?.lat, point?.lng]);

  useEffect(() => {
    const handleDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setFocused(false);
      }
    };
    document.addEventListener('mousedown', handleDocClick);
    return () => document.removeEventListener('mousedown', handleDocClick);
  }, []);

  const localCandidates = useMemo<SearchCandidate[]>(() => {
    const trimmed = text.trim().toLowerCase();
    if (!trimmed || trimmed === (point?.label ?? '').trim().toLowerCase()) return [];

    const matched: SearchCandidate[] = [];
    for (const st of stations) {
      const hay = `${st.statNm} ${st.addr} ${st.location}`.toLowerCase();
      if (!hay.includes(trimmed)) continue;
      matched.push({
        id: `st-${st.statId}`,
        kind: 'station',
        label: st.statNm,
        sublabel: st.addr,
        lat: st.lat,
        lng: st.lng,
        statId: st.statId,
      });
      if (matched.length >= 5) break;
    }
    return matched;
  }, [text, point?.label, stations]);

  const runGeocodeSearch = async () => {
    const query = text.trim();
    if (!query) return;

    if (!apiBase) {
      setSearchNotice('주소 검색 서버가 설정되지 않았습니다. 지도 찍기를 이용해 주세요.');
      return;
    }

    setFocused(true);
    setSearching(true);
    setSearchNotice(null);
    try {
      const res = await fetch(`${apiBase}/geocode?query=${encodeURIComponent(query)}`, {
        signal: AbortSignal.timeout(8000),
      });
      const payload = (await res.json()) as {
        ok?: boolean;
        error?: string;
        results?: Array<{
          label: string;
          roadAddress?: string;
          jibunAddress?: string;
          lat: number;
          lng: number;
        }>;
      };
      if (!res.ok || !payload.ok) {
        setRemoteResults([]);
        setSearchNotice(payload.error || '주소를 검색하지 못했습니다.');
        return;
      }

      const items = (payload.results ?? []).map<SearchCandidate>((item, idx) => ({
        id: `addr-${idx}-${item.lat}-${item.lng}`,
        kind: 'address',
        label: item.label,
        sublabel:
          item.jibunAddress && item.jibunAddress !== item.label ? item.jibunAddress : undefined,
        lat: item.lat,
        lng: item.lng,
      }));
      setRemoteResults(items);
      if (items.length === 0 && localCandidates.length === 0) {
        setSearchNotice(
          '주소를 찾지 못했습니다. 도로명/지번 주소로 검색하거나 지도 찍기를 이용해 주세요.',
        );
      }
    } catch {
      setRemoteResults([]);
      setSearchNotice('주소 검색 중 오류가 발생했습니다.');
    } finally {
      setSearching(false);
    }
  };

  const candidates = [...remoteResults, ...localCandidates];
  const showDropdown =
    focused && (candidates.length > 0 || searching || Boolean(searchNotice));

  return (
    <div className="route-field-wrap" ref={wrapRef}>
      <div className="route-field-row">
        <span className={`route-role-badge ${role}`}>{badgeLabel}</span>
        <div className="route-input-box">
          <input
            type="text"
            value={text}
            onFocus={() => setFocused(true)}
            onChange={(e) => {
              setText(e.target.value);
              setRemoteResults([]);
              setSearchNotice(null);
              setFocused(true);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void runGeocodeSearch();
              }
            }}
            placeholder={placeholder}
            aria-label={`${badgeLabel} 입력`}
          />
          <button
            type="button"
            className="route-icon-btn"
            onClick={() => void runGeocodeSearch()}
            disabled={searching || !text.trim()}
            title="주소 검색"
            aria-label="주소 검색"
          >
            {searching ? <Loader2 size={14} className="spin-icon" /> : <Search size={14} />}
          </button>
        </div>

        {canUseMyLocation && onUseMyLocation && (
          <button
            type="button"
            className="route-mini-btn"
            onClick={onUseMyLocation}
            title="현재 GPS 위치를 출발지로 사용"
          >
            <Crosshair size={12} />
            <span>내 위치</span>
          </button>
        )}

        <button
          type="button"
          className={`route-mini-btn ${isPicking ? 'is-picking' : ''}`}
          onClick={onTogglePick}
          title={`지도에서 ${badgeLabel} 찍기`}
        >
          <MapPin size={12} />
          <span>{isPicking ? '찍는중' : '지도'}</span>
        </button>
      </div>

      {showDropdown && (
        <div className="route-candidates" role="listbox">
          {searching && <div className="route-candidate-notice">주소 검색 중...</div>}
          {!searching && searchNotice && (
            <div className="route-candidate-notice">{searchNotice}</div>
          )}
          {candidates.map((item) => (
            <button
              key={item.id}
              type="button"
              className="route-candidate-item"
              onClick={() => {
                onSelectPoint({
                  lat: item.lat,
                  lng: item.lng,
                  label: item.label,
                  statId: item.statId,
                });
                setText(item.label);
                setRemoteResults([]);
                setSearchNotice(null);
                setFocused(false);
              }}
            >
              <span className={`route-cand-tag ${item.kind}`}>
                {item.kind === 'station' ? '충전소' : '주소'}
              </span>
              <span className="route-cand-text">
                <strong>{item.label}</strong>
                {item.sublabel && <small>{item.sublabel}</small>}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function RoutePanel({
  startPoint,
  goalPoint,
  waypoints,
  routeOption,
  corridorKm,
  onlyAlongRoute,
  activeRoute,
  routeLoading,
  routeError,
  matchedCount,
  pickTarget,
  userLocation,
  stations,
  apiBase,
  onChangeStart,
  onChangeGoal,
  onSwapPoints,
  onRemoveWaypoint,
  onSetPickTarget,
  onChangeOption,
  onChangeCorridor,
  onToggleOnlyAlongRoute,
  onSearchRoute,
  onClearRoute,
  onClose,
}: RoutePanelProps) {
  const [collapsed, setCollapsed] = useState(false);
  const lastCollapsedRouteRef = useRef<ActiveRoute | null>(null);

  useEffect(() => {
    if (!activeRoute) {
      lastCollapsedRouteRef.current = null;
      return;
    }
    if (
      activeRoute !== lastCollapsedRouteRef.current &&
      typeof window !== 'undefined' &&
      window.innerWidth <= 820
    ) {
      lastCollapsedRouteRef.current = activeRoute;
      setCollapsed(true);
    }
  }, [activeRoute]);

  const distanceText = activeRoute ? formatRouteDistanceM(activeRoute.summary.distance) : '';
  const durationText = activeRoute ? formatDurationMs(activeRoute.summary.duration) : '';
  const tollText = activeRoute ? formatWon(activeRoute.summary.tollFare) : '';

  return (
    <section className={`route-panel ${collapsed ? 'is-collapsed' : ''}`} aria-label="경로 충전소 탐색">
      <div className="route-panel-header">
        <div className="route-panel-title">
          <Navigation size={15} />
          <span>경로 주변 충전소 찾기</span>
        </div>
        <div className="route-panel-header-actions">
          {activeRoute && (
            <button
              type="button"
              className="route-header-chip"
              onClick={() => setCollapsed((prev) => !prev)}
            >
              {collapsed ? (
                <>
                  <ChevronDown size={13} /> 편집
                </>
              ) : (
                <>
                  <ChevronUp size={13} /> 접기
                </>
              )}
            </button>
          )}
          <button
            type="button"
            className="route-header-close"
            onClick={onClose}
            aria-label="경로 모드 닫기"
            title="경로 모드 닫기"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="route-panel-body">
          <div className="route-points-stack">
            <PointField
              role="start"
              badgeLabel="출발"
              placeholder="출발 주소, 충전소명 또는 지도 찍기"
              point={startPoint}
              isPicking={pickTarget === 'start'}
              canUseMyLocation={Boolean(userLocation)}
              stations={stations}
              apiBase={apiBase}
              onSelectPoint={(pt) => {
                onChangeStart(pt);
                if (pickTarget === 'start') onSetPickTarget(null);
              }}
              onUseMyLocation={() => {
                if (!userLocation) return;
                onChangeStart({
                  lat: userLocation.lat,
                  lng: userLocation.lng,
                  label: '내 현재 위치',
                });
                if (pickTarget === 'start') onSetPickTarget(null);
              }}
              onTogglePick={() => onSetPickTarget(pickTarget === 'start' ? null : 'start')}
            />

            <div className="route-swap-row">
              <button
                type="button"
                className="route-swap-btn"
                onClick={onSwapPoints}
                disabled={!startPoint && !goalPoint}
                title="출발지/도착지 바꾸기"
              >
                <ArrowUpDown size={12} /> 출발 ↔ 도착 바꾸기
              </button>
            </div>

            <PointField
              role="goal"
              badgeLabel="도착"
              placeholder="도착 주소, 충전소명 또는 지도 찍기"
              point={goalPoint}
              isPicking={pickTarget === 'goal'}
              canUseMyLocation={false}
              stations={stations}
              apiBase={apiBase}
              onSelectPoint={(pt) => {
                onChangeGoal(pt);
                if (pickTarget === 'goal') onSetPickTarget(null);
              }}
              onTogglePick={() => onSetPickTarget(pickTarget === 'goal' ? null : 'goal')}
            />
          </div>

          {waypoints.length > 0 && (
            <div className="route-waypoints-row">
              {waypoints.map((wp, idx) => (
                <span key={`${wp.statId ?? wp.label}-${idx}`} className="route-waypoint-chip">
                  <span>
                    경유{idx + 1}: {wp.label}
                  </span>
                  <button
                    type="button"
                    onClick={() => onRemoveWaypoint(idx)}
                    aria-label={`경유 ${idx + 1} 삭제`}
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="route-controls-row">
            <div className="route-chip-group" role="group" aria-label="경로 옵션">
              {ROUTE_OPTION_LABELS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`route-chip ${routeOption === opt.id ? 'selected' : ''}`}
                  onClick={() => onChangeOption(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="route-action-group">
              {(startPoint || goalPoint || activeRoute || waypoints.length > 0) && (
                <button
                  type="button"
                  className="route-reset-btn"
                  onClick={onClearRoute}
                  title="경로 초기화"
                >
                  <RotateCcw size={12} /> 초기화
                </button>
              )}
              <button
                type="button"
                className="route-search-btn"
                disabled={!startPoint || !goalPoint || routeLoading}
                onClick={onSearchRoute}
              >
                {routeLoading ? (
                  <>
                    <Loader2 size={13} className="spin-icon" /> 탐색중
                  </>
                ) : (
                  '경로 찾기'
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {routeError && <div className="route-error-bar">{routeError}</div>}

      {activeRoute && (
        <div className="route-summary-footer">
          <div className="route-summary-metrics">
            <strong>총 {distanceText}</strong>
            <span>· 약 {durationText}</span>
            <span>· 통행료 {tollText}</span>
            <span className="route-matched-badge">경로 주변 {matchedCount}곳</span>
          </div>

          <div className="route-corridor-row">
            <span className="route-corridor-label">반경</span>
            <div className="route-chip-group" role="group" aria-label="경로 반경 필터">
              {CORRIDOR_OPTIONS.map((km) => (
                <button
                  key={km}
                  type="button"
                  className={`route-chip ${corridorKm === km ? 'selected' : ''}`}
                  onClick={() => onChangeCorridor(km)}
                >
                  {km}km
                </button>
              ))}
            </div>
            <button
              type="button"
              className={`route-chip ${onlyAlongRoute ? 'selected-blue' : ''}`}
              onClick={onToggleOnlyAlongRoute}
            >
              경로 주변만
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
