import { FoldBody, FoldButton, useWindowFold } from './WindowFold';
import { Presence } from './Presence';
import type { CSSProperties, ComponentType } from 'react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowUpDown,
  ChevronDown,
  ChevronUp,
  Crosshair,
  Ellipsis,
  Loader2,
  MapPin,
  MessageCircle,
  MessageSquare,
  Navigation,
  RefreshCw,
  RotateCcw,
  Search,
  Share2,
  X,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type {
  ActiveRoute,
  Coordinates,
  MapPickTarget,
  NacsStation,
  OnRouteRangeAdvice,
  RouteOption,
  RoutePoint,
  RouteRecommendation,
} from '../types';
import { isMobileDevice } from '../utils/geo';
import {
  MAX_ROUTE_WAYPOINTS,
  ROUTE_OPTION_LABELS,
  buildKakaoRouteAppUrl,
  buildNaverRouteAppUrl,
  buildShareableRouteUrl,
  buildTmapAndroidRouteAppUrl,
  buildTmapIosRouteAppUrl,
  calculateEvTollFare,
  formatDurationMs,
  formatRouteDistanceM,
  formatWon,
} from '../utils/route';
import {
  buildSmsShareUrl,
  createShortRouteShareUrl,
  isIosShareDevice,
  loadKakaoShare,
  shareCoordinatesToTesla,
} from '../utils/routeShare';
import { RouteDetourList } from './RouteDetourList';
import { TeslaEmblem } from './TeslaEmblem';

interface RouteShareAction {
  label: string;
  title?: string;
  icon: LucideIcon | ComponentType<{ size?: number }>;
  color: 'naver' | 'kakao' | 'tmap' | 'tesla' | 'share';
  href?: string;
  onClick?: () => void;
  disabled?: boolean;
}

interface RoutePanelProps {
  startPoint: RoutePoint | null;
  goalPoint: RoutePoint | null;
  waypoints: RoutePoint[];
  routeOption: RouteOption;
  showAllStationsWithRoute: boolean;
  activeRoute: ActiveRoute | null;
  routeLoading: boolean;
  routeError: string | null;
  onRouteCount: number;
  recommendations: RouteRecommendation[];
  recLoading: boolean;
  showRecsManually: boolean;
  showDetourList: boolean;
  rangeAdvice?: OnRouteRangeAdvice | null;
  vehicleBatteryLevel?: number;
  canRefreshVehicle?: boolean;
  vehicleRefreshing?: boolean;
  vehicleRefreshNote?: string | null;
  onRefreshVehicle?: () => void;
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
  onToggleShowAllStations: () => void;
  onToggleShowRecs: () => void;
  onAcceptRecommendation: (rec: RouteRecommendation) => void;
  onSearchRoute: () => void;
  onClearRoute: () => void;
  onClose: () => void;
}

interface SearchCandidate {
  id: string;
  kind: 'place' | 'address' | 'station';
  label: string;
  sublabel?: string;
  lat: number;
  lng: number;
  statId?: string;
}

const ROUTE_OPTIONS = Object.keys(ROUTE_OPTION_LABELS) as RouteOption[];

function RouteOptionSelect({ value, onChange, disabled }: { value: RouteOption; disabled: boolean; onChange: (option: RouteOption) => void }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const position = useCallback(() => {
    if (!trigger.current || !menu.current) return;
    const anchor = trigger.current.getBoundingClientRect();
    const above = window.innerHeight - anchor.bottom < 220 && anchor.top > window.innerHeight - anchor.bottom;
    Object.assign(menu.current.style, {
      left: `${Math.max(8, Math.min(anchor.left, window.innerWidth - 190))}px`,
      top: above ? 'auto' : `${anchor.bottom + 4}px`,
      bottom: above ? `${window.innerHeight - anchor.top + 4}px` : 'auto',
      maxHeight: `${Math.max(44, (above ? anchor.top : window.innerHeight - anchor.bottom) - 12)}px`,
    });
  }, []);
  useEffect(() => {
    if (!open) return;
    window.addEventListener('scroll', position, true);
    window.addEventListener('resize', position);
    return () => {
      window.removeEventListener('scroll', position, true);
      window.removeEventListener('resize', position);
    };
  }, [open, position]);

  return (
    <div>
      <button type="button" className="route-chip route-option-trigger" ref={trigger} disabled={disabled}
        aria-label={`경로 기준: ${ROUTE_OPTION_LABELS[value]}`}
        aria-expanded={open} aria-controls={id} popoverTarget={id}>
        {ROUTE_OPTION_LABELS[value]}<ChevronDown size={14} />
      </button>
      <div popover="auto" id={id} ref={menu} className="route-option-menu" role="group" aria-label="경로 기준"
        onBeforeToggle={event => { if (event.newState === 'open') position(); }}
        onToggle={event => setOpen(event.newState === 'open')}>
        {ROUTE_OPTIONS.map(option => (
          <button type="button" key={option} aria-pressed={value === option} onClick={() => {
            menu.current?.hidePopover();
            trigger.current?.focus();
            if (option !== value) onChange(option);
          }}>{ROUTE_OPTION_LABELS[option]}</button>
        ))}
      </div>
    </div>
  );
}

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
  const abortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);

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
    return () => {
      document.removeEventListener('mousedown', handleDocClick);
      abortRef.current?.abort();
    };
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

  const runPlaceSearch = useCallback(
    async (rawQuery: string, showEmptyNotice: boolean) => {
      const query = rawQuery.trim();
      if (!query) return;

      if (!apiBase) {
        if (showEmptyNotice) {
          setSearchNotice('검색 서버가 설정되지 않았습니다. 지도 찍기를 이용해 주세요.');
        }
        return;
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++reqSeqRef.current;

      setFocused(true);
      setSearching(true);
      setSearchNotice(null);
      try {
        const res = await fetch(`${apiBase}/place-search?query=${encodeURIComponent(query)}`, {
          signal: AbortSignal.any
            ? AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])
            : controller.signal,
        });
        const payload = (await res.json()) as {
          ok?: boolean;
          error?: string;
          results?: Array<{
            kind?: 'place' | 'address';
            label: string;
            roadAddress?: string;
            jibunAddress?: string;
            category?: string;
            lat: number;
            lng: number;
          }>;
        };

        if (reqSeqRef.current !== seq) return;

        if (!res.ok || !payload.ok) {
          setRemoteResults([]);
          if (showEmptyNotice) {
            setSearchNotice(payload.error || '장소·주소를 검색하지 못했습니다.');
          }
          return;
        }

        const items = (payload.results ?? []).map<SearchCandidate>((item, idx) => {
          const kind = item.kind === 'place' ? 'place' : 'address';
          const addrText = item.roadAddress || item.jibunAddress || '';
          const sublabel =
            kind === 'place'
              ? [addrText, item.category?.split('>').pop()?.trim()].filter(Boolean).join(' · ')
              : item.jibunAddress && item.jibunAddress !== item.label
                ? item.jibunAddress
                : undefined;

          return {
            id: `${kind}-${idx}-${item.lat}-${item.lng}`,
            kind,
            label: item.label,
            sublabel: sublabel || undefined,
            lat: item.lat,
            lng: item.lng,
          };
        });
        setRemoteResults(items);
        if (items.length === 0 && localCandidates.length === 0 && showEmptyNotice) {
          setSearchNotice(
            '검색 결과가 없습니다. 다른 장소명이나 주소로 검색하거나 지도 찍기를 이용해 주세요.',
          );
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (reqSeqRef.current !== seq) return;
        setRemoteResults([]);
        if (showEmptyNotice) {
          setSearchNotice('장소·주소 검색 중 오류가 발생했습니다.');
        }
      } finally {
        if (reqSeqRef.current === seq) {
          setSearching(false);
        }
      }
    },
    [apiBase, localCandidates.length],
  );

  useEffect(() => {
    const trimmed = text.trim();
    if (!focused || trimmed.length < 2 || trimmed === (point?.label ?? '').trim()) {
      return;
    }
    const timer = window.setTimeout(() => {
      void runPlaceSearch(trimmed, false);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [text, focused, point?.label, runPlaceSearch]);

  const candidates = [...localCandidates, ...remoteResults];
  const showDropdown =
    focused && (candidates.length > 0 || searching || Boolean(searchNotice));
  const isGpsStart = role === 'start' && point?.label === '내 현재 위치';

  return (
    <div className="route-field-wrap" ref={wrapRef}>
      <div className="route-field-row">
        <span className={`route-role-badge ${role}`}>{badgeLabel}</span>
        <div className="route-input-box">
          <input
            type="text"
            value={text}
            onFocus={() => {
              setFocused(true);
              if (isGpsStart && text === point.label) setText('');
            }}
            onBlur={() => {
              if (isGpsStart && !text.trim()) setText(point.label);
            }}
            onChange={(e) => {
              setText(e.target.value);
              setRemoteResults([]);
              setSearchNotice(null);
              setFocused(true);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void runPlaceSearch(text, true);
              }
            }}
            placeholder={placeholder}
            aria-label={`${badgeLabel} 입력`}
          />
          <button
            type="button"
            className="route-icon-btn"
            onClick={() => void runPlaceSearch(text, true)}
            disabled={searching || !text.trim()}
            title="장소·주소 검색"
            aria-label="장소·주소 검색"
          >
            {searching ? <Loader2 size={14} className="spin-icon" /> : <Search size={14} />}
          </button>
        </div>

        {canUseMyLocation && onUseMyLocation && (
          <button
            type="button"
            className="route-mini-btn"
            onClick={() => {
              onUseMyLocation();
              setText('내 현재 위치');
              setRemoteResults([]);
              setSearchNotice(null);
              setFocused(false);
            }}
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

      <Presence>{showDropdown && (
        <div className="route-candidates" role="listbox">
          {searching && candidates.length === 0 && (
            <div className="route-candidate-notice">장소·주소 검색 중...</div>
          )}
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
                {item.kind === 'station' ? '충전소' : item.kind === 'place' ? '장소' : '주소'}
              </span>
              <span className="route-cand-text">
                <strong>{item.label}</strong>
                {item.sublabel && <small>{item.sublabel}</small>}
              </span>
            </button>
          ))}
        </div>
      )}</Presence>
    </div>
  );
}

export function RoutePanel({
  startPoint,
  goalPoint,
  waypoints,
  routeOption,
  showAllStationsWithRoute,
  activeRoute,
  routeLoading,
  routeError,
  onRouteCount,
  recommendations,
  recLoading,
  showRecsManually,
  showDetourList,
  rangeAdvice = null,
  vehicleBatteryLevel = 0,
  canRefreshVehicle = false,
  vehicleRefreshing = false,
  vehicleRefreshNote = null,
  onRefreshVehicle,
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
  onToggleShowAllStations,
  onToggleShowRecs,
  onAcceptRecommendation,
  onSearchRoute,
  onClearRoute,
  onClose,
}: RoutePanelProps) {
  const [collapsed, setCollapsed] = useState(false);
  const windowFold = useWindowFold();
  const [shareDialOpen, setShareDialOpen] = useState(false);
  const shareDialId = useId();
  const shareDialButtonRef = useRef<HTMLButtonElement>(null);
  const sharePopoverRef = useRef<HTMLDivElement>(null);
  const shareOptionsRef = useRef<HTMLDivElement>(null);
  const closingShareAnimations = useRef<Animation[] | null>(null);
  const [shareFeedback, setShareFeedback] = useState<string | null>(null);
  const [shortShare, setShortShare] = useState<{ key: string; url: string } | null>(null);
  const [kakaoShare, setKakaoShare] = useState<Awaited<ReturnType<typeof loadKakaoShare>>>();
  const lastCollapsedRouteRef = useRef<ActiveRoute | null>(null);
  const shareTimerRef = useRef<number | null>(null);
  const mobile = isMobileDevice();

  const positionSharePopover = useCallback(() => {
    const trigger = shareDialButtonRef.current;
    const popover = sharePopoverRef.current;
    if (!trigger || !popover) return;

    const { clientHeight } = document.documentElement;
    const anchor = trigger.getBoundingClientRect();
    const centerX = anchor.left + anchor.width / 2;
    const centerY = anchor.top + anchor.height / 2;
    popover.style.left = `${centerX}px`;
    popover.style.top = `${centerY}px`;
    popover.toggleAttribute('data-note-above', clientHeight - centerY < 150);
  }, []);

  const resetShareDialClosing = () => {
    const animations = closingShareAnimations.current;
    closingShareAnimations.current = null;
    animations?.forEach((animation) => animation.cancel());
    if (shareOptionsRef.current) shareOptionsRef.current.inert = false;
  };

  const closeShareDial = () => {
    const popover = sharePopoverRef.current;
    const options = shareOptionsRef.current;
    if (!popover || !options || closingShareAnimations.current) return;

    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      popover.hidePopover();
      return;
    }

    const startFrames = Array.from(options.children, (action) => {
      const { transform, opacity } = getComputedStyle(action);
      return { action, transform, opacity };
    });
    options.inert = true;
    const animations = startFrames.map(({ action, transform, opacity }) =>
      action.animate([
        { transform, opacity },
        { transform: 'translate(-50%, -50%) scale(.65)', opacity: 0 },
      ], { duration: 300, easing: 'cubic-bezier(.3, 0, .8, .35)', fill: 'forwards' })
    );
    closingShareAnimations.current = animations;
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (closingShareAnimations.current === animations && popover.matches(':popover-open')) {
        popover.hidePopover();
      }
    });
  };

  useEffect(() => {
    if (!shareDialOpen) return;
    positionSharePopover();
    window.addEventListener('resize', positionSharePopover);
    window.addEventListener('scroll', positionSharePopover, true);
    return () => {
      window.removeEventListener('resize', positionSharePopover);
      window.removeEventListener('scroll', positionSharePopover, true);
    };
  }, [positionSharePopover, shareDialOpen]);

  useEffect(() => {
    setShareFeedback(null);
    if (!activeRoute) {
      lastCollapsedRouteRef.current = null;
      return;
    }
    if (
      activeRoute.path !== lastCollapsedRouteRef.current?.path &&
      !lastCollapsedRouteRef.current?.alternatives?.some(route => route.path === activeRoute.path) &&
      typeof window !== 'undefined' &&
      window.innerWidth <= 820
    ) {
      setCollapsed(true);
    }
    lastCollapsedRouteRef.current = activeRoute;
  }, [activeRoute]);

  useEffect(() => {
    return () => {
      if (shareTimerRef.current !== null) {
        window.clearTimeout(shareTimerRef.current);
      }
    };
  }, []);

  const showTimedFeedback = (msg: string) => {
    setShareFeedback(msg);
    if (shareTimerRef.current !== null) {
      window.clearTimeout(shareTimerRef.current);
    }
    shareTimerRef.current = window.setTimeout(() => setShareFeedback(null), 2500);
  };

  const effectiveRoute = useMemo(() => {
    if (!activeRoute) return null;
    const start =
      startPoint &&
      startPoint.lat === activeRoute.start.lat &&
      startPoint.lng === activeRoute.start.lng &&
      startPoint.label
        ? { ...activeRoute.start, label: startPoint.label }
        : activeRoute.start;
    const goal =
      goalPoint &&
      goalPoint.lat === activeRoute.goal.lat &&
      goalPoint.lng === activeRoute.goal.lng &&
      goalPoint.label
        ? { ...activeRoute.goal, label: goalPoint.label }
        : activeRoute.goal;
    return { ...activeRoute, start, goal, waypoints };
  }, [activeRoute, startPoint, goalPoint, waypoints]);

  const mapShareUrl = effectiveRoute ? buildShareableRouteUrl(effectiveRoute) : '';
  useEffect(() => {
    if (!effectiveRoute || !mapShareUrl) return;
    const controller = new AbortController();
    if (apiBase) {
      void createShortRouteShareUrl(apiBase, effectiveRoute, controller.signal).then((result) => {
        if (!controller.signal.aborted && result) {
          setShortShare({ key: mapShareUrl, url: result.url });
        }
      });
    }
    loadKakaoShare()
      ?.then((sdk) => {
        if (!controller.signal.aborted) setKakaoShare(sdk);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [apiBase, effectiveRoute, mapShareUrl]);

  const ios = mobile && isIosShareDevice();
  const android = mobile && /Android/i.test(navigator.userAgent);
  const tmapUrl = effectiveRoute && android
    ? buildTmapAndroidRouteAppUrl(effectiveRoute)
    : effectiveRoute && ios
      ? buildTmapIosRouteAppUrl(effectiveRoute)
      : null;
  const workerShareUrl =
    effectiveRoute && apiBase ? buildShareableRouteUrl(effectiveRoute, `${apiBase}/share/route`) : '';
  const shortShareUrl = shortShare?.key === mapShareUrl ? shortShare.url : '';
  const primaryShareUrl = shortShareUrl || workerShareUrl || mapShareUrl;
  const shareTitle = effectiveRoute ? `CT NACS 충전지도 · ${effectiveRoute.goal.label || '도착지'}` : '';
  const shareDescription = effectiveRoute
    ? [
        effectiveRoute.start.label || '출발지',
        ...effectiveRoute.waypoints.map((point) => point.label || '경유지'),
        effectiveRoute.goal.label || '도착지',
      ].join(' → ')
    : '';

  const distanceText = activeRoute ? formatRouteDistanceM(activeRoute.summary.distance) : '';
  const durationText = activeRoute ? formatDurationMs(activeRoute.summary.duration) : '';
  const evToll = activeRoute ? calculateEvTollFare(activeRoute.summary.tollFare) : null;
  const tollText = evToll ? formatWon(evToll.discountedFare) : '';
  const showRecSection = Boolean(activeRoute && showDetourList);

  const handleShareRoute = async (chooseKakao = false) => {
    if (!primaryShareUrl) return;
    if (chooseKakao && kakaoShare && effectiveRoute) {
      try {
        const kakaoText = [
          shareTitle,
          shareDescription,
          distanceText && durationText ? `${distanceText} · 약 ${durationText}` : '',
        ]
          .filter(Boolean)
          .join('\n')
          .slice(0, 200);
        kakaoShare.Share.sendDefault({
          objectType: 'text',
          text: kakaoText,
          link: { mobileWebUrl: primaryShareUrl, webUrl: primaryShareUrl },
          buttons: [
            {
              title: '지도에서 경로 보기',
              link: { mobileWebUrl: primaryShareUrl, webUrl: primaryShareUrl },
            },
          ],
        });
        return;
      } catch {
        // The system share menu remains available if Kakao sharing fails.
      }
    }

    if (typeof navigator.share === 'function') {
      try {
        if (chooseKakao) showTimedFeedback('공유 메뉴에서 카카오톡을 선택하세요');
        await navigator.share({ title: shareTitle, text: shareDescription, url: primaryShareUrl });
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
      }
    }

    try {
      await navigator.clipboard.writeText(primaryShareUrl);
      showTimedFeedback(chooseKakao ? '링크를 복사했습니다. 카카오톡에 붙여넣으세요' : '경로 링크가 복사되었습니다');
    } catch {
      showTimedFeedback('경로 링크를 복사하지 못했습니다');
    }
  };

  const shareActions: RouteShareAction[] = [];
  if (effectiveRoute && mobile) {
    shareActions.push(
      { label: '네이버지도', icon: Navigation, color: 'naver', href: buildNaverRouteAppUrl(effectiveRoute) },
      { label: '카카오맵', icon: Navigation, color: 'kakao', href: buildKakaoRouteAppUrl(effectiveRoute) },
    );
    if (tmapUrl || ios) {
      shareActions.push({
        label: '티맵', icon: Navigation, color: 'tmap', href: tmapUrl ?? undefined,
        disabled: !tmapUrl,
      });
    }
    shareActions.push({
      label: 'Tesla',
      title: effectiveRoute.waypoints.length
        ? '도착지 좌표를 Tesla 앱으로 공유'
        : '목적지 좌표를 Tesla 앱으로 공유',
      icon: TeslaEmblem,
      color: 'tesla',
      onClick: () => shareCoordinatesToTesla(effectiveRoute.goal, showTimedFeedback),
    });
  }
  if (effectiveRoute) {
    shareActions.push({
      label: '카카오톡',
      icon: MessageCircle,
      color: 'kakao',
      onClick: () => void handleShareRoute(true),
    });
    if (mobile) {
      shareActions.push({
        label: '문자', title: '문자 메시지', icon: MessageSquare, color: 'share',
        href: buildSmsShareUrl(shareTitle, primaryShareUrl, ios),
      });
    }
    shareActions.push({
      label: '더보기',
      title: '더보기 · 다른 앱으로 경로 공유',
      icon: Ellipsis,
      color: 'share',
      onClick: () => void handleShareRoute(),
    });
  }

  return (
    <section className={`route-panel ${collapsed ? 'is-collapsed' : ''}`} aria-label="경로상 충전소 탐색">
      <div className="route-panel-header">
        <div className="route-panel-title">
          <Navigation size={15} />
          <span>경로상 충전소 찾기</span>
        </div>
        <div className="route-panel-header-actions">
          {activeRoute && !windowFold.folded && (
            <button
              type="button"
              className="route-header-chip"
              onClick={() => setCollapsed((prev) => !prev)}
            >
              {collapsed ? (
                <>
                  <ChevronDown size={13} /> 경로 편집
                </>
              ) : (
                <>
                  <ChevronUp size={13} /> 경로 편집 접기
                </>
              )}
            </button>
          )}
          <FoldButton fold={windowFold} title="경로상 충전소 찾기" />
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

      <FoldBody fold={windowFold}>
        <Presence fold>{!collapsed && (
          <div className="route-panel-body">
            <div className="route-points-stack">
              <PointField
                role="start"
                badgeLabel="출발"
                placeholder="출발 장소명, 주소, 충전소 또는 지도 찍기"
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
                placeholder="도착 장소명, 주소, 충전소 또는 지도 찍기"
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

            {!activeRoute && waypoints.length > 0 && (
              <div className="route-waypoints-row">
                {waypoints.map((wp, idx) => (
                  <span key={`${wp.statId ?? wp.label}-${idx}`} className="route-waypoint-chip">
                    <span>
                      경유{idx + 1}: {wp.label}
                    </span>
                    {mobile && (
                      <button
                        type="button"
                        className="route-waypoint-tesla-btn"
                        onClick={() => shareCoordinatesToTesla(wp, showTimedFeedback)}
                        aria-label={`경유 ${idx + 1} 좌표를 Tesla 앱으로 공유`}
                        title="Tesla 앱으로 경유지 공유"
                      >
                        <TeslaEmblem />
                      </button>
                    )}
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
              <RouteOptionSelect value={routeOption} onChange={onChangeOption} disabled={routeLoading} />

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

            <div className="route-hint-text">
              {mobile
                ? '지도를 꾹 눌러 출발·도착지 지정'
                : '지도 우클릭으로 출발·도착지 지정'}
            </div>
          </div>
        )}</Presence>

        <Presence>{routeError && <div className="route-error-bar">{routeError}</div>}</Presence>

        {activeRoute && (
          <div className="route-summary-footer">
            <div className="route-summary-metrics">
              <strong>총 {distanceText}</strong>
              <span>· 약 {durationText}</span>
              {evToll && evToll.baseFare > 0 && evToll.discountPct > 0 ? (
                <span
                  title={`일반 통행료 ${formatWon(evToll.baseFare)} · ${evToll.year}년 전기차 ${evToll.discountPct}% 할인 반영`}
                >
                  · 통행료 {tollText} (EV {evToll.discountPct}%↓)
                </span>
              ) : (
                <span>· 통행료 {tollText}</span>
              )}
              <span className={`route-matched-badge ${onRouteCount === 0 ? 'is-empty' : ''}`}>
                경로상 {onRouteCount}곳
              </span>
            </div>

            {rangeAdvice?.active && (
              <div
                className={`route-range-banner ${
                  rangeAdvice.unreachableWarning
                    ? 'warn'
                    : rangeAdvice.needsCharge
                      ? 'recommend'
                      : 'ok'
                }`}
              >
                <div className="route-range-text">
                  {(() => {
                    const batteryPrefix =
                      vehicleBatteryLevel > 0
                        ? `${vehicleBatteryLevel}% (${rangeAdvice.estRangeKm}km)`
                        : `예상 ${rangeAdvice.estRangeKm}km`;
                    if (rangeAdvice.unreachableWarning) {
                      return (
                        <span>
                          ⚠️ {batteryPrefix} · 도착 배터리 {rangeAdvice.safetyMarginPct}%를 남길 수 있는 경로상 충전소 없음
                        </span>
                      );
                    }
                    if (rangeAdvice.needsCharge && rangeAdvice.recommendedStationName) {
                      return (
                        <span>
                          ⚡ {batteryPrefix} · <strong>{rangeAdvice.recommendedStationName}</strong>{' '}
                          추천 (도착 예상{' '}
                          {rangeAdvice.arrivalAtRecommendedSocPct}% /{' '}
                          {rangeAdvice.arrivalAtRecommendedKm}km)
                        </span>
                      );
                    }
                    if (rangeAdvice.needsCharge) {
                      return (
                        <span>
                          ⚡ {batteryPrefix} · 경로 중간 충전 권장 (직행 시 예상 {rangeAdvice.arrivalSocPct}% /{' '}
                          {rangeAdvice.arrivalRangeKm}km)
                        </span>
                      );
                    }
                    return (
                      <span>
                        ⚡ {batteryPrefix} · 충전 없이 도착 가능 (도착 예상 {rangeAdvice.arrivalSocPct}% /{' '}
                        {rangeAdvice.arrivalRangeKm}km)
                      </span>
                    );
                  })()}
                  <small className="route-range-note">
                    초록 · {rangeAdvice.reachableKm >= activeRoute.summary.distance / 1000
                      ? '목적지까지 주행 가능 예상'
                      : `출발 후 약 ${Math.round(rangeAdvice.reachableKm)}km까지 여유 확보 · 이후 노랑은 충전 권장`}
                    {activeRoute.summary.distance > rangeAdvice.estRangeKm * 1000 &&
                      ` · 출발 후 약 ${rangeAdvice.estRangeKm}km부터 빨강 (예상 배터리 0% 이후)`}
                  </small>
                  <Presence>{vehicleRefreshNote && (
                    <small className="route-range-note">{vehicleRefreshNote}</small>
                  )}</Presence>
                </div>
                {canRefreshVehicle && onRefreshVehicle && (
                  <button
                    type="button"
                    className="route-range-refresh-btn"
                    onClick={onRefreshVehicle}
                    disabled={vehicleRefreshing}
                    title="테슬라 차량 최신 배터리 및 예상 주행거리 새로고침"
                    aria-label="차량 배터리 새로고침"
                  >
                    <RefreshCw size={11} className={vehicleRefreshing ? 'spin-icon' : ''} />
                    <span>갱신</span>
                  </button>
                )}
              </div>
            )}

            <div className="route-corridor-row">
              <button
                type="button"
                className={`route-chip ${showAllStationsWithRoute ? 'selected-blue' : ''}`}
                onClick={onToggleShowAllStations}
              >
                전체 충전소<span className="route-corridor-detail"> 함께 보기</span>
              </button>
              {!mobile && effectiveRoute && (
                <button type="button" className="route-chip route-kakao-direct" onClick={() => void handleShareRoute(true)}>
                  <MessageCircle size={15} aria-hidden="true" /> 카카오톡
                </button>
              )}
              {mobile && shareActions.length > 0 && (
                <div className="route-share-actions">
                  <button
                    type="button"
                    ref={shareDialButtonRef}
                    className="route-share-trigger"
                    aria-label="공유"
                    title="경로 공유"
                    aria-expanded={shareDialOpen}
                    aria-controls={shareDialId}
                    popoverTarget={shareDialId}
                  >
                    <Share2 size={17} aria-hidden="true" />
                  </button>
                  <div
                    id={shareDialId}
                    ref={sharePopoverRef}
                    className="route-share-popover"
                    style={{
                      '--share-circle-step': `${360 / shareActions.length}deg`,
                    } as CSSProperties}
                    popover="auto"
                    aria-label="길안내 및 공유"
                    onBeforeToggle={(event) => {
                      resetShareDialClosing();
                      if (event.newState === 'open') positionSharePopover();
                    }}
                    onToggle={(event) => setShareDialOpen(event.newState === 'open')}
                  >
                    <div className="route-share-dial">
                      <button
                        type="button"
                        className="route-share-trigger"
                        aria-label="닫기"
                        title="공유 메뉴 닫기"
                        onClick={closeShareDial}
                      >
                        <X size={17} aria-hidden="true" />
                      </button>
                      <div ref={shareOptionsRef} className="route-share-options" role="group" aria-label="길안내 및 공유">
                        {shareActions.map(({ label, title, icon: Icon, color, href, onClick, disabled }, index) => {
                          const props = {
                            className: `route-nav-btn ${color}`,
                            'aria-label': title,
                            title,
                            style: {
                              '--share-index': shareActions.length === 1 ? 0.5 : index,
                              '--share-delay': `${index * 190 / Math.max(1, shareActions.length - 1)}ms`,
                            } as CSSProperties,
                          };
                          const content = (
                            <>
                              <Icon size={color === "tesla" ? 16 : 15} aria-hidden="true" />
                              <span>{label}</span>
                            </>
                          );
                          return href ? (
                            <a key={title ?? label} {...props} href={href} onClick={() => sharePopoverRef.current?.hidePopover()}>{content}</a>
                          ) : (
                            <button
                              key={title ?? label}
                              {...props}
                              type="button"
                              disabled={disabled}
                              onClick={() => {
                                onClick?.();
                                sharePopoverRef.current?.hidePopover();
                              }}
                            >
                              {content}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    {effectiveRoute && ios && !tmapUrl && (
                      <p className="route-share-feedback route-share-note">아이폰 티맵으로는 경유지 2곳까지 보낼 수 있습니다.</p>
                    )}
                  </div>
                </div>
              )}
              {onRouteCount > 0 && waypoints.length < MAX_ROUTE_WAYPOINTS && (
                <button
                  type="button"
                  className={`route-chip ${showRecsManually ? 'selected' : ''}`}
                  onClick={onToggleShowRecs}
                >
                  + 경유 추천
                </button>
              )}
            </div>

            <Presence>{shareFeedback && <div className="route-share-feedback" role="status">{shareFeedback}</div>}</Presence>

            {waypoints.length > 0 && (
              <div className="route-waypoints-row">
                {waypoints.map((wp, idx) => (
                  <span key={`${wp.statId ?? wp.label}-${idx}`} className="route-waypoint-chip">
                    <span>
                      경유{idx + 1}: {wp.label}
                    </span>
                    {mobile && (
                      <button
                        type="button"
                        className="route-waypoint-tesla-btn"
                        onClick={() => shareCoordinatesToTesla(wp, showTimedFeedback)}
                        aria-label={`경유 ${idx + 1} 좌표를 Tesla 앱으로 공유`}
                        title="Tesla 앱으로 경유지 공유"
                      >
                        <TeslaEmblem />
                      </button>
                    )}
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
          </div>
        )}

        <Presence fold>{showRecSection && (
          <div className="desktop-route-detours">
            <RouteDetourList
              onRouteCount={onRouteCount}
              recommendations={recommendations}
              recLoading={recLoading}
              onAcceptRecommendation={onAcceptRecommendation}
            />
          </div>
        )}</Presence>
      </FoldBody>
    </section>
  );
}
