import { StationBadge, AddedBadge } from './NewBadge';
import { Loader2, Plus, Sparkles } from 'lucide-react';
import type { RouteRecommendation } from '../types';
import { formatDistance, getOperatorShortName, hasAvailabilityCount, isTeslaStation } from '../utils/geo';
import { formatDeltaDistanceM, formatDeltaDurationMs } from '../utils/route';
import { TeslaEmblem } from './TeslaEmblem';

interface RouteDetourListProps {
  onRouteCount: number;
  recommendations: RouteRecommendation[];
  recLoading: boolean;
  onAcceptRecommendation: (recommendation: RouteRecommendation) => void;
}

export function RouteDetourList({
  onRouteCount,
  recommendations,
  recLoading,
  onAcceptRecommendation,
}: RouteDetourListProps) {
  return (
    <div className="route-rec-section">
      <div className="route-rec-header">
        <div className="route-rec-title">
          <Sparkles size={13} />
          <strong>
            {onRouteCount === 0
              ? '경로상에 충전소가 없습니다'
              : '경로 변경 최소 추천 경유 충전소'}
          </strong>
        </div>
        <span className="route-rec-sub">
          {onRouteCount === 0
            ? '경로 변경이 가장 적은 추천 경유 충전소 (누르면 경유지 추가)'
            : '누르면 경유지에 추가하고 경로를 다시 탐색합니다'}
        </span>
      </div>

      {recLoading ? (
        <div className="route-rec-loading">
          <Loader2 size={14} className="spin-icon" />
          <span>최소 우회 경유 충전소 계산 중...</span>
        </div>
      ) : recommendations.length === 0 ? (
        <div className="route-rec-empty">
          현재 필터 조건에 맞는 추천 경유 충전소가 없습니다.
        </div>
      ) : (
        <div className="route-rec-list">
          {recommendations.map((rec, idx) => {
            const { station } = rec;
            const isTesla = isTeslaStation(station);
            const hasActualDelta =
              rec.extraDistanceM != null && rec.extraDurationMs != null;
            const deltaLabel = hasActualDelta
              ? `${formatDeltaDistanceM(rec.extraDistanceM!)} · ${formatDeltaDurationMs(rec.extraDurationMs!)}`
              : station.routeOffsetKm != null
                ? `경로에서 ${formatDistance(station.routeOffsetKm)}`
                : '';

            return (
              <button
                key={station.statId}
                type="button"
                className="route-rec-card"
                onClick={() => onAcceptRecommendation(rec)}
              >
                <div className="route-rec-card-top">
                  <span className="route-rec-rank">추천 {idx + 1}</span>
                  <span className="route-rec-name">
                    {isTesla ? (
                      <span className="operator-tag tesla">
                        <TeslaEmblem />
                        <span>테슬라</span>
                      </span>
                    ) : (
                      <span className="operator-tag">{getOperatorShortName(station)}</span>
                    )}
                    <StationBadge station={station} />{station.statNm}
                  </span>
                </div>
                <div className="route-rec-card-bottom">
                  {deltaLabel && <span className="route-rec-delta">{deltaLabel}</span>}
                  <span className="route-rec-status">
                    {!hasAvailabilityCount(station)
                      ? `${station.totalCount}기`
                      : `대기 ${station.availableCount}/${station.totalCount}`}
                    <AddedBadge station={station} />
                  </span>
                  <span className="route-rec-add">
                    <Plus size={11} /> 경유 추가
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
