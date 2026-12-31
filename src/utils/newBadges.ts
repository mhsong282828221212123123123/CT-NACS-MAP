import type { NacsStation } from '../types';

export const NEW_PERIOD = 14 * 24 * 60 * 60 * 1000;

export function isRecent(timestamp?: string, now = Date.now()) {
  if (!timestamp) return false;
  const age = now - Date.parse(timestamp);
  return age >= 0 && age < NEW_PERIOD;
}

export function hasAddedCharger(station: NacsStation) {
  return station.chargers.some(charger => isRecent(charger.addedAt));
}
