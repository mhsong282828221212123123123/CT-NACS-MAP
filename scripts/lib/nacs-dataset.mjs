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
