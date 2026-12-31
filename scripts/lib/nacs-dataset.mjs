// Older deployments may still return a mixed dataset during status refreshes.
export function evChargerDataset(dataset) {
  const stations = dataset.stations.filter(
    (station) => station.dataSource !== 'supercharge.info' && (station.dataSource || !station.statId?.startsWith('SC-')),
  );
  return {
    ...dataset,
    source: '한국환경공단 EvCharger Open API',
    totalStations: stations.length,
    totalChargers: stations.reduce((sum, station) => sum + station.totalCount, 0),
    stations,
  };
}

// Only a full inventory can establish a first appearance. Keep missing IDs
// so temporary omissions from the feed never restart the badge period.
export function trackAdditions(current, previous) {
  const baseline = previous && !previous.isSample && previous.stations?.length;
  const seen = new Map(Object.entries(previous?.missingIds ?? {}));
  if (baseline) {
    for (const station of previous.stations) {
      seen.set(station.statId, station.firstSeenAt ?? null);
      for (const charger of station.chargers) {
        seen.set(`${station.statId}:${charger.chgerId}`, charger.addedAt ?? null);
      }
    }
  }
  const missing = new Map(seen);
  for (const station of current.stations) {
    const id = station.statId;
    const isNew = baseline && !seen.has(id);
    const firstSeenAt = isNew ? current.updatedAt : seen.get(id);
    if (firstSeenAt) station.firstSeenAt = firstSeenAt;
    missing.delete(id);
    for (const charger of station.chargers) {
      const key = `${id}:${charger.chgerId}`;
      const addedAt = baseline && !isNew && !seen.has(key) ? current.updatedAt : seen.get(key);
      if (addedAt) charger.addedAt = addedAt;
      missing.delete(key);
    }
  }
  current.masterUpdatedAt = current.updatedAt;
  if (missing.size) current.missingIds = Object.fromEntries(missing);
  return current;
}
