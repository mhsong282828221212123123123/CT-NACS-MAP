import { useCallback, useEffect, useState } from 'react';
import {
  BatteryCharging,
  Car,
  ExternalLink,
  Loader2,
  Power,
  RefreshCw,
  Unlink,
  X,
} from 'lucide-react';
import type {
  TeslaConfigInfo,
  TeslaVehicleSummary,
  VehicleChargeState,
} from '../types';

interface TeslaLinkModalProps {
  apiBase: string;
  vehicleState: VehicleChargeState;
  teslaSessionId: string | null;
  oauthNotice?: string | null;
  onChangeVehicleState: (next: VehicleChargeState) => void;
  onClearSession: () => void;
  onClose: () => void;
}

const MANUAL_PRESETS: Array<{ label: string; batteryLevel: number; estRangeKm: number }> = [
  { label: '180km (장거리 충전 필요)', batteryLevel: 40, estRangeKm: 180 },
  { label: '280km', batteryLevel: 62, estRangeKm: 280 },
  { label: '420km (충분)', batteryLevel: 90, estRangeKm: 420 },
];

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
  vehicleState,
  teslaSessionId,
  oauthNotice = null,
  onChangeVehicleState,
  onClearSession,
  onClose,
}: TeslaLinkModalProps) {
  const [config, setConfig] = useState<TeslaConfigInfo | null>(null);
  const [configLoading, setConfigLoading] = useState(Boolean(apiBase));

  const [vehicles, setVehicles] = useState<TeslaVehicleSummary[]>([]);
  const [selectedVin, setSelectedVin] = useState<string>(vehicleState.vin ?? '');
  const [vehiclesLoading, setVehiclesLoading] = useState(false);
  const [chargeLoading, setChargeLoading] = useState(false);
  const [isAsleep, setIsAsleep] = useState(false);
  const [apiError, setApiError] = useState<string | null>(oauthNotice);
  const [apiInfo, setApiInfo] = useState<string | null>(null);

  const [manualBattery, setManualBattery] = useState<string>(String(vehicleState.batteryLevel));
  const [manualRangeKm, setManualRangeKm] = useState<string>(String(vehicleState.estRangeKm));
  const [reserveKm, setReserveKm] = useState<string>(String(vehicleState.reserveKm || 45));

  useEffect(() => {
    setManualBattery(String(vehicleState.batteryLevel));
    setManualRangeKm(String(vehicleState.estRangeKm));
    setReserveKm(String(vehicleState.reserveKm || 45));
  }, [vehicleState.batteryLevel, vehicleState.estRangeKm, vehicleState.reserveKm]);

  useEffect(() => {
    if (!apiBase) {
      setConfigLoading(false);
      return;
    }
    let cancelled = false;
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
  }, [apiBase]);

  const fetchChargeState = useCallback(
    async (vin: string, displayName: string | undefined, wake: boolean) => {
      if (!apiBase || !teslaSessionId || !vin) return;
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
        if (!res.ok || !payload.ok || payload.estRangeKm == null) {
          setApiError(payload.error || '차량 충전 상태를 불러오지 못했습니다.');
          return;
        }

        const parsedReserve = Math.max(10, Math.min(150, Math.round(Number(reserveKm) || 45)));
        onChangeVehicleState({
          enabled: true,
          source: 'tesla',
          vin,
          vehicleName: displayName || vehicleState.vehicleName || 'Tesla 차량',
          batteryLevel: Number(payload.batteryLevel ?? 0),
          estRangeKm: Number(payload.estRangeKm ?? 0),
          ratedRangeKm: payload.ratedRangeKm,
          chargingState: payload.chargingState,
          chargeLimitSoc: payload.chargeLimitSoc,
          reserveKm: parsedReserve,
          fetchedAt: payload.fetchedAt,
        });
        setApiInfo('실시간 차량 충전 상태를 반영했습니다.');
      } catch {
        setApiError('차량 상태 조회 중 네트워크 오류가 발생했습니다.');
      } finally {
        setChargeLoading(false);
      }
    },
    [apiBase, teslaSessionId, reserveKm, vehicleState.vehicleName, onChangeVehicleState, onClearSession],
  );

  useEffect(() => {
    if (!apiBase || !teslaSessionId) return;
    let cancelled = false;
    setVehiclesLoading(true);
    setApiError(null);

    fetch(`${apiBase}/tesla/vehicles`, {
      headers: { 'X-Tesla-Session': teslaSessionId },
      cache: 'no-store',
      signal: AbortSignal.timeout(12000),
    })
      .then(async (res) => ({
        status: res.status,
        ok: res.ok,
        payload: (await res.json()) as {
          ok?: boolean;
          error?: string;
          vehicles?: TeslaVehicleSummary[];
        },
      }))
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
  }, [apiBase, teslaSessionId, onClearSession]);

  const handleStartOAuth = () => {
    if (!apiBase) return;
    const returnTo = `${window.location.origin}${window.location.pathname}${window.location.search}`;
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
    setApiInfo('테슬라 계정 연동을 해제했습니다.');
    if (vehicleState.source === 'tesla') {
      onChangeVehicleState({
        ...vehicleState,
        source: 'manual',
        enabled: false,
        vin: undefined,
        vehicleName: undefined,
      });
    }
  };

  const applyManualValues = (nextBat: number, nextRange: number, nextReserve: number) => {
    const safeBattery = Math.max(1, Math.min(100, Math.round(nextBat)));
    const safeRange = Math.max(10, Math.min(1000, Math.round(nextRange)));
    const safeReserve = Math.max(10, Math.min(150, Math.round(nextReserve)));
    onChangeVehicleState({
      enabled: true,
      source: 'manual',
      vehicleName: '직접 입력',
      batteryLevel: safeBattery,
      estRangeKm: safeRange,
      reserveKm: safeReserve,
      fetchedAt: new Date().toISOString(),
    });
  };

  const selectedVehicleObj = vehicles.find((v) => (v.vin || v.id) === selectedVin);

  return (
    <div
      className="disclaimer-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="tesla-link-modal-title"
      onClick={onClose}
    >
      <div className="disclaimer-modal tesla-link-modal" onClick={(e) => e.stopPropagation()}>
        <div className="disclaimer-modal-header">
          <h2 id="tesla-link-modal-title" className="tesla-modal-title">
            <Car size={18} />
            <span>테슬라 차량 연동 (실험실)</span>
          </h2>
          <button
            type="button"
            className="icon-close-btn"
            onClick={onClose}
            aria-label="테슬라 연동 창 닫기"
          >
            <X size={18} />
          </button>
        </div>

        <label className="tesla-master-toggle">
          <input
            type="checkbox"
            checked={vehicleState.enabled}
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
          <div className="tesla-active-pill">
            <BatteryCharging size={14} />
            <span>
              현재 적용: <strong>{vehicleState.batteryLevel}%</strong> · 예상{' '}
              <strong>{vehicleState.estRangeKm}km</strong> (도착 여유 {vehicleState.reserveKm}km)
              {vehicleState.source === 'tesla' && vehicleState.vehicleName
                ? ` · ${vehicleState.vehicleName}`
                : ' · 직접 입력'}
            </span>
          </div>
        )}

        <section className="tesla-section">
          <h3>1. 테슬라 계정 연동 (Tesla Fleet API)</h3>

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
                    disabled={chargeLoading || !selectedVin}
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
                    disabled={chargeLoading}
                    onClick={() =>
                      void fetchChargeState(selectedVin, selectedVehicleObj?.displayName, true)
                    }
                  >
                    <Power size={13} />
                    <span>차량 깨워서 조회</span>
                  </button>
                </div>
              )}

              {vehicleState.source === 'tesla' && vehicleState.fetchedAt && (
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
          ) : config?.configured ? (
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
                설정되지 않았습니다. 아래 <strong>직접 입력</strong>으로도 바로 테스트할 수
                있습니다.
              </p>
              <ul className="tesla-setup-list">
                <li>
                  Worker 환경 변수/시크릿: <code>TESLA_CLIENT_ID</code>,{' '}
                  <code>TESLA_CLIENT_SECRET</code>, <code>TESLA_PUBLIC_KEY_PEM</code>
                </li>
                <li>
                  Redirect URI:{' '}
                  <code>
                    {config?.redirectUri || 'https://ct-nacs-status.ddno2898.workers.dev/tesla/callback'}
                  </code>
                </li>
                <li>
                  Public Key URL:{' '}
                  <code>
                    {config?.publicKeyUrl ||
                      'https://ct-nacs-status.ddno2898.workers.dev/.well-known/appspecific/com.tesla.3p.public-key.pem'}
                  </code>
                </li>
              </ul>
            </div>
          )}

          {apiError && <div className="tesla-feedback error">{apiError}</div>}
          {apiInfo && <div className="tesla-feedback info">{apiInfo}</div>}
        </section>

        <section className="tesla-section">
          <h3>2. 예상 주행거리 직접 입력 (즉시 테스트)</h3>
          <div className="tesla-preset-row">
            {MANUAL_PRESETS.map((preset) => (
              <button
                key={preset.estRangeKm}
                type="button"
                className="tesla-preset-btn"
                onClick={() => {
                  setManualBattery(String(preset.batteryLevel));
                  setManualRangeKm(String(preset.estRangeKm));
                  applyManualValues(preset.batteryLevel, preset.estRangeKm, Number(reserveKm) || 45);
                }}
              >
                {preset.label}
              </button>
            ))}
          </div>

          <div className="tesla-manual-grid">
            <label>
              <span>배터리 (%)</span>
              <input
                type="number"
                min={1}
                max={100}
                value={manualBattery}
                onChange={(e) => setManualBattery(e.target.value)}
              />
            </label>
            <label>
              <span>예상 주행거리 (km)</span>
              <input
                type="number"
                min={10}
                max={1000}
                value={manualRangeKm}
                onChange={(e) => setManualRangeKm(e.target.value)}
              />
            </label>
            <label>
              <span>도착 최소 여유 (km)</span>
              <input
                type="number"
                min={10}
                max={150}
                value={reserveKm}
                onChange={(e) => setReserveKm(e.target.value)}
              />
            </label>
          </div>

          <div className="tesla-manual-actions">
            <button
              type="button"
              className="tesla-btn-primary"
              onClick={() =>
                applyManualValues(
                  Number(manualBattery) || 60,
                  Number(manualRangeKm) || 240,
                  Number(reserveKm) || 45,
                )
              }
            >
              적용하고 추천 활성화
            </button>
            {vehicleState.enabled && (
              <button
                type="button"
                className="tesla-btn-ghost"
                onClick={() =>
                  onChangeVehicleState({
                    ...vehicleState,
                    enabled: false,
                  })
                }
              >
                비활성화
              </button>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
