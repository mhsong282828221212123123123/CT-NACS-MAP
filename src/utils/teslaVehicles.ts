import type { TeslaVehicleSummary } from '../types';

async function fetchVehicles(apiBase: string, session: string) {
  const res = await fetch(`${apiBase}/tesla/vehicles`, {
    headers: { 'X-Tesla-Session': session },
    cache: 'no-store',
    signal: AbortSignal.timeout(12000),
  });
  const payload = (await res.json()) as {
    ok?: boolean;
    error?: string;
    vehicles?: TeslaVehicleSummary[];
  };
  return { status: res.status, ok: res.ok, payload };
}

// OAuth 복귀 시 설정 창과 초기 배터리 조회가 같은 목록 요청을 공유한다.
const pending = new Map<string, ReturnType<typeof fetchVehicles>>();

export function loadTeslaVehicles(apiBase: string, session: string) {
  const key = JSON.stringify([apiBase, session]);
  const current = pending.get(key);
  if (current) return current;
  const request = fetchVehicles(apiBase, session).finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

export function hasChargeReading<T extends { batteryLevel?: number; estRangeKm?: number; fetchedAt?: string }>(
  data: T,
): data is T & { batteryLevel: number; estRangeKm: number; fetchedAt: string } {
  return typeof data.batteryLevel === 'number' && data.batteryLevel >= 0 && data.batteryLevel <= 100 &&
    typeof data.estRangeKm === 'number' && Number.isFinite(data.estRangeKm) && data.estRangeKm >= 0 &&
    Number.isFinite(Date.parse(data.fetchedAt ?? ''));
}
