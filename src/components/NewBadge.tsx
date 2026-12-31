import type { NacsStation } from '../types';
import { hasAddedCharger, isRecent } from '../utils/newBadges';

export function StationBadge({ station }: { station: NacsStation }) {
  return isRecent(station.firstSeenAt)
    ? <span className="new-badge" title="신규 충전소" aria-label="신규 충전소">NEW</span>
    : null;
}

export function AddedBadge({ station, addedAt }: { station?: NacsStation; addedAt?: string }) {
  return (station ? hasAddedCharger(station) : isRecent(addedAt))
    ? <span className="new-badge added" title="충전기 증설" aria-label="충전기 증설">NEW</span>
    : null;
}
