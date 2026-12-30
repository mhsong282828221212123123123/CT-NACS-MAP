import { hasChargeReading, loadTeslaVehicles } from '../utils/teslaVehicles';
import { FoldBody, FoldButton, useWindowFold } from './WindowFold';
import { Presence } from './Presence';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  BatteryCharging,
  Car,
  ExternalLink,
  Info,
  Loader2,
  Moon,
  Power,
  RefreshCw,
  Settings,
  Sun,
  Unlink,
  X,
} from 'lucide-react';
import type {
  TeslaConfigInfo,
  TeslaVehicleSummary,
  VehicleChargeState,
} from '../types';
import { SAFETY_MARGIN_OPTIONS, normalizeSafetyMarginPct } from '../utils/route';

interface TeslaLinkModalProps {
  apiBase: string;
  children: React.ReactNode;
  darkMode: boolean;
  vehicleState: VehicleChargeState;
  vehicleRefreshing: boolean;
  teslaSessionId: string | null;
  oauthNotice?: string | null;
  onChangeDarkMode: (dark: boolean) => void;
  onChangeVehicleState: React.Dispatch<React.SetStateAction<VehicleChargeState>>;
  onClearSession: () => void;
  onClose: () => void;
}

function formatFetchedTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('ko-KR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(d);
}

export function TeslaLinkModal({
  apiBase,
  children,
  darkMode,
  vehicleState,
  vehicleRefreshing,
  teslaSessionId,
  oauthNotice = null,
  onChangeDarkMode,
  onChangeVehicleState,
  onClearSession,
  onClose,
}: TeslaLinkModalProps) {
  const currentMargin = normalizeSafetyMarginPct(vehicleState.safetyMarginPct);
  const permissionsId = useId();
  const windowFold = useWindowFold();
  const [showPermissions, setShowPermissions] = useState(false);
  const [config, setConfig] = useState<TeslaConfigInfo | null>(null);
  const [retry, setRetry] = useState(0);
  const [configLoading, setConfigLoading] = useState(Boolean(apiBase));

  const [vehicles, setVehicles] = useState<TeslaVehicleSummary[]>([]);
  const [selectedVin, setSelectedVin] = useState<string>(vehicleState.vin ?? '');
  const [vehiclesLoading, setVehiclesLoading] = useState(false);
  const [chargeLoading, setChargeLoading] = useState(false);
  const [isAsleep, setIsAsleep] = useState(false);
  const [apiError, setApiError] = useState<string | null>(oauthNotice);
  const [apiInfo, setApiInfo] = useState<string | null>(null);

  useEffect(() => {
    if (!apiBase) {
      setConfigLoading(false);
      return;
    }
    let cancelled = false;
    setConfig(null);
    setConfigLoading(true);
    fetch(`${apiBase}/tesla/config`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    })
      .then(async (res) => (res.ok ? ((await res.json()) as { ok?: boolean } & TeslaConfigInfo) : null))
      .then((payload) => {
        if (!cancelled && payload?.ok) {
          setConfig({
            configured: Boolean(payload.configured),
            publicKeyConfigured: Boolean(payload.publicKeyConfigured),
            redirectUri: payload.redirectUri,
            publicKeyUrl: payload.publicKeyUrl,
            regionBase: payload.regionBase,
          });
        }
      })
      .catch(() => {
        // Leave config null if worker is unreachable.
      })
      .finally(() => {
        if (!cancelled) setConfigLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [apiBase, retry]);

  const readingEpoch = useRef(0);
  useEffect(() => {
    const invalidate = () => {
      readingEpoch.current++;
      setChargeLoading(false);
      setIsAsleep(false);
      setApiInfo(null);
    };
    const handleVisibility = () => { if (document.hidden) invalidate(); };
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', invalidate);
    return () => {
      readingEpoch.current++;
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', invalidate);
    };
  }, [teslaSessionId]);

  const fetchChargeState = useCallback(
    async (vin: string, displayName: string | undefined, wake: boolean) => {
      if (!apiBase || !teslaSessionId || !vin) return;
      const epoch = ++readingEpoch.current;
      setChargeLoading(true);
      setApiError(null);
      setApiInfo(null);
      setIsAsleep(false);

      try {
        const res = await fetch(
          `${apiBase}/tesla/charge-state?vin=${encodeURIComponent(vin)}&wake=${wake ? '1' : '0'}`,
          {
            headers: { 'X-Tesla-Session': teslaSessionId },
            cache: 'no-store',
            signal: AbortSignal.timeout(20000),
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

        if (epoch !== readingEpoch.current) return;
        if (res.status === 401) {
          onClearSession();
          setApiError(payload.error || '테슬라 연동 세션이 만료되었습니다. 다시 연결해 주세요.');
          return;
        }
        if (payload.asleep) {
          setIsAsleep(true);
          setApiInfo(payload.error || '차량이 절전 상태입니다.');
          return;
        }
        if (!res.ok || !payload.ok || !hasChargeReading(payload)) {
          setApiError(payload.error || '차량 충전 상태를 불러오지 못했습니다.');
          return;
        }

        onChangeVehicleState((prev) => ({
          enabled: prev.source === 'tesla' ? prev.enabled : true,
          source: 'tesla',
          vin,
          vehicleName: displayName || vehicleState.vehicleName || 'Tesla 차량',
          batteryLevel: payload.batteryLevel,
          estRangeKm: payload.estRangeKm,
          ratedRangeKm: payload.ratedRangeKm,
          chargingState: payload.chargingState,
          chargeLimitSoc: payload.chargeLimitSoc,
          safetyMarginPct: normalizeSafetyMarginPct(prev.safetyMarginPct),
          fetchedAt: payload.fetchedAt,
        }));
        setApiInfo('실시간 차량 충전 상태를 반영했습니다.');
      } catch {
        if (epoch !== readingEpoch.current) return;
        setApiError('차량 상태 조회 중 네트워크 오류가 발생했습니다.');
      } finally {
        if (epoch === readingEpoch.current) setChargeLoading(false);
      }
    },
    [
      apiBase,
      teslaSessionId,
      vehicleState.vehicleName,
      currentMargin,
      onChangeVehicleState,
      onClearSession,
    ],
  );

  useEffect(() => {
    if (!apiBase || !teslaSessionId) return;
    let cancelled = false;
    setVehiclesLoading(true);
    setApiError(null);

    loadTeslaVehicles(apiBase, teslaSessionId)
      .then(({ status, ok, payload }) => {
        if (cancelled) return;
        if (status === 401) {
          onClearSession();
          setApiError(payload.error || '테슬라 연동 세션이 만료되었습니다. 다시 연결해 주세요.');
          return;
        }
        if (!ok || !payload.ok) {
          setApiError(payload.error || '차량 목록을 불러오지 못했습니다.');
          return;
        }
        const list = payload.vehicles ?? [];
        setVehicles(list);
        if (list.length > 0) {
          setSelectedVin((prev) => {
            const matched = list.find((v) => v.vin === prev || v.id === prev) ?? list[0];
            return matched.vin || matched.id;
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setApiError('차량 목록 조회 중 네트워크 오류가 발생했습니다.');
        }
      })
      .finally(() => {
        if (!cancelled) setVehiclesLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [apiBase, teslaSessionId, onClearSession, retry]);

  const handleStartOAuth = () => {
    if (!apiBase) return;
    const returnTo = window.location.href.split('#')[0];
    window.location.href = `${apiBase}/tesla/auth-start?returnTo=${encodeURIComponent(returnTo)}`;
  };

  const handleDisconnect = async () => {
    if (apiBase && teslaSessionId) {
      await fetch(`${apiBase}/tesla/disconnect`, {
        method: 'POST',
        headers: { 'X-Tesla-Session': teslaSessionId },
      }).catch(() => {});
    }
    onClearSession();
    setVehicles([]);
    setIsAsleep(false);
    setApiError(null);
    setApiInfo('테슬라 계정 연동을 해제했습니다.');
    onChangeVehicleState({
      enabled: false,
      source: 'tesla',
      batteryLevel: 0,
      estRangeKm: 0,
      safetyMarginPct: currentMargin,
    });
  };

  const hasTelemetry = Boolean(teslaSessionId) && hasChargeReading(vehicleState);
  const selectedVehicleObj = vehicles.find((v) => (v.vin || v.id) === selectedVin);

  return (
    <div
      className="disclaimer-modal-backdrop" data-minimized={windowFold.folded}
      role="dialog"
      aria-modal={!windowFold.folded}
      aria-labelledby="tesla-link-modal-title"
      onClick={onClose}
    >
      <div className="disclaimer-modal tesla-link-modal" onClick={(e) => e.stopPropagation()}>
        <div className="disclaimer-modal-header">
          <h2 id="tesla-link-modal-title" className="tesla-modal-title">
            <Settings size={18} />
            <span>설정</span>
          </h2>
          <FoldButton fold={windowFold} title="설정" />
          <button
            type="button"
            className="icon-close-btn"
            onClick={onClose}
            aria-label="설정 창 닫기"
          >
            <X size={18} />
          </button>
        </div>

        <FoldBody fold={windowFold}>
          <div className="settings-theme-card">
            <div className="settings-theme-label">
              {darkMode ? <Moon size={16} /> : <Sun size={16} />}
              <div>
                <strong>다크 모드 (지도 + UI)</strong>
                <span>야간 주행 시 지도와 화면 눈부심을 줄입니다</span>
              </div>
            </div>
            <div className="settings-segmented" role="group" aria-label="화면 테마 선택">
              <button
                type="button"
                className={!darkMode ? 'selected' : ''}
                onClick={() => onChangeDarkMode(false)}
              >
                라이트
              </button>
              <button
                type="button"
                className={darkMode ? 'selected' : ''}
                onClick={() => onChangeDarkMode(true)}
              >
                다크
              </button>
            </div>
          </div>

          <section className="tesla-section">
            <h3 className="settings-section-heading">
              <Car size={15} />
              <span>테슬라 차량 연동 &amp; 경로 충전 추천</span>
            </h3>

            <label className="tesla-master-toggle">
              <input
                type="checkbox"
                checked={vehicleState.enabled}
                disabled={!hasTelemetry && !vehicleState.enabled}
                onChange={(e) =>
                  onChangeVehicleState({
                    ...vehicleState,
                    enabled: e.target.checked,
                  })
                }
              />
              <span>예상 주행거리 기반 경로 충전 추천 사용</span>
            </label>

            {vehicleState.enabled && (
              <>
                <div className="settings-margin-box">
                  <div className="settings-margin-header">
                    <strong>주행 안전마진</strong>
                    <span>도착 시 남길 최소 배터리</span>
                  </div>
                  <div className="settings-margin-group" role="group" aria-label="주행 안전마진 선택">
                    {SAFETY_MARGIN_OPTIONS.map((opt) => (
                      <button
                        key={opt}
                        type="button"
                        className={`settings-margin-btn ${currentMargin === opt ? 'selected' : ''}`}
                        onClick={() =>
                          onChangeVehicleState({
                            ...vehicleState,
                            safetyMarginPct: opt,
                          })
                        }
                      >
                        {opt}%
                      </button>
                    ))}
                  </div>
                </div>

                <div className="tesla-safety-note">
                  <Info size={14} aria-hidden="true" />
                  <div className="tesla-summary-lines">
                    <p>목적지와 추천 충전소에 도착할 때 <strong>배터리 {currentMargin}% 이상</strong> 남기도록 계산합니다.</p>
                  </div>
                </div>
              </>
            )}

            {vehicleState.enabled && hasTelemetry && (
              <div className="tesla-active-pill">
                <BatteryCharging size={14} aria-hidden="true" />
                <div className="tesla-summary-lines">
                  <p className="tesla-summary-metrics">
                    <span>배터리 <strong>{vehicleState.batteryLevel}%</strong></span>
                    <span>예상 주행거리 <strong>{vehicleState.estRangeKm}km</strong></span>
                  </p>
                  <p className="tesla-summary-metrics">
                    <span>도착 안전마진 <strong>{currentMargin}%</strong></span>
                  </p>
                  {vehicleState.vehicleName && (
                    <p className="tesla-summary-vehicle">{vehicleState.vehicleName}</p>
                  )}
                </div>
              </div>
            )}

            <div className="tesla-account-heading">
              <h4>테슬라 계정 연동 (Tesla Fleet API)</h4>
              <button
                type="button"
                className="tesla-btn-ghost"
                aria-expanded={showPermissions}
                aria-controls={permissionsId}
                onClick={() => setShowPermissions((open) => !open)}
              >
                <Info size={14} aria-hidden="true" />
                권한 안내
              </button>
            </div>
            <Presence fold>{showPermissions && (
              <dl id={permissionsId} className="tesla-permissions">
              <dt>계정 확인 및 연결 유지</dt>
              <dd>연동할 Tesla 계정을 확인하고, 매번 다시 로그인하지 않아도 연결을 유지합니다.</dd>
              <dt>차량 정보</dt>
              <dd>계정의 차량 목록을 표시하고, 선택한 차량의 배터리 잔량·예상 주행거리·충전 상태를 조회합니다.</dd>
              </dl>
            )}</Presence>

            {configLoading ? (
              <p className="tesla-muted">
                <Loader2 size={13} className="spin-icon" /> 서버 연동 설정 확인 중...
              </p>
            ) : teslaSessionId ? (
              <div className="tesla-connected-box">
                {vehiclesLoading ? (
                  <p className="tesla-muted">
                    <Loader2 size={13} className="spin-icon" /> 차량 목록 불러오는 중...
                  </p>
                ) : vehicles.length > 0 ? (
                  <div className="tesla-vehicle-row">
                    <select
                      value={selectedVin}
                      onChange={(e) => setSelectedVin(e.target.value)}
                      aria-label="연동할 테슬라 차량 선택"
                    >
                      {vehicles.map((v) => {
                        const val = v.vin || v.id;
                        return (
                          <option key={val} value={val}>
                            {v.displayName} ({v.state === 'online' ? '온라인' : '절전'})
                          </option>
                        );
                      })}
                    </select>
                    <button
                      type="button"
                      className="tesla-btn-primary"
                      disabled={chargeLoading || vehicleRefreshing || !selectedVin}
                      onClick={() =>
                        void fetchChargeState(selectedVin, selectedVehicleObj?.displayName, false)
                      }
                    >
                      {chargeLoading ? (
                        <Loader2 size={13} className="spin-icon" />
                      ) : (
                        <RefreshCw size={13} />
                      )}
                      <span>충전 상태 불러오기</span>
                    </button>
                  </div>
                ) : (
                  <p className="tesla-muted">계정에 등록된 차량을 찾지 못했습니다.</p>
                )}

                {isAsleep && selectedVin && (
                  <div className="tesla-wake-box">
                    <span>차량이 절전 상태라 응답하지 않습니다.</span>
                    <button
                      type="button"
                      className="tesla-btn-wake"
                      disabled={chargeLoading || vehicleRefreshing}
                      onClick={() =>
                        void fetchChargeState(selectedVin, selectedVehicleObj?.displayName, true)
                      }
                    >
                      <Power size={13} />
                      <span>차량 깨워서 조회</span>
                    </button>
                  </div>
                )}

                {!hasTelemetry && !isAsleep && !apiError && (
                  <p className="tesla-muted" role="status">
                    {vehicleRefreshing || chargeLoading ? '현재 배터리 확인 중…' : '현재 배터리를 확인할 수 없습니다. 충전 상태를 다시 불러와 주세요.'}
                  </p>
                )}
                {hasTelemetry && vehicleState.fetchedAt && (
                  <div className="tesla-telemetry-meta">
                    <span>배터리 {vehicleState.batteryLevel}%</span>
                    <span>예상 {vehicleState.estRangeKm}km</span>
                    {vehicleState.chargingState && <span>상태: {vehicleState.chargingState}</span>}
                    <span>조회: {formatFetchedTime(vehicleState.fetchedAt)}</span>
                  </div>
                )}

                <button type="button" className="tesla-btn-ghost" onClick={() => void handleDisconnect()}>
                  <Unlink size={13} />
                  <span>연동 해제</span>
                </button>
              </div>
            ) : !config ? (
              <div className="tesla-setup-box">
                <p className="tesla-muted">차량 연동 서버에 연결할 수 없습니다. 네트워크를 확인해 주세요.</p>
                <button type="button" className="tesla-btn-ghost" onClick={() => setRetry(n => n + 1)}>
                  다시 시도
                </button>
              </div>
            ) : config.configured ? (
              <div className="tesla-oauth-box">
                <p className="tesla-muted">
                  테슬라 계정으로 로그인하면 차량의 현재 배터리(%)와 예상 주행거리를 바로 가져옵니다.
                </p>
                <button type="button" className="tesla-btn-primary" onClick={handleStartOAuth}>
                  <ExternalLink size={13} />
                  <span>테슬라 계정 연결하기</span>
                </button>
              </div>
            ) : (
              <div className="tesla-setup-box">
                <p className="tesla-muted">
                  Cloudflare Worker(<code>ct-nacs-status</code>)에 Tesla Fleet API 키가 아직
                  설정되지 않았습니다.
                </p>
              </div>
            )}

            <Presence>{apiError && <div className="tesla-feedback error">
              {apiError}
              {teslaSessionId && !vehiclesLoading && vehicles.length === 0 && (
                <button type="button" className="tesla-btn-ghost" onClick={() => setRetry(n => n + 1)}>
                  차량 목록 다시 조회
                </button>
              )}
            </div>}</Presence>
            <Presence>{apiInfo && <div className="tesla-feedback info">{apiInfo}</div>}</Presence>
          </section>
          {children}
          <a className="settings-guide-link"
            href="https://docs.google.com/forms/d/1DjdD4hnnp_zwFIGk2sac98hNWzavlowu6B6VB0H2w38"
            target="_blank" rel="noopener noreferrer">
            건의 / 버그리포트
          </a>
          <a className="settings-guide-link"
            href="https://ct-studio.app/"
            target="_blank" rel="noreferrer">
            동행터렛의 정크박스
          </a>
          <a className="settings-guide-link" href={`${import.meta.env.BASE_URL}guide/`}>지도 이용 안내</a>
        </FoldBody>
      </div>
    </div>
  );
}
