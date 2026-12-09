import { useState } from 'react';
import type { Coordinates } from '../types';
import { TeslaEmblem } from './TeslaEmblem';

interface TeslaDestinationShareProps {
  destination: Coordinates;
  hasWaypoints?: boolean;
}

export function TeslaDestinationShare({
  destination,
  hasWaypoints = false,
}: TeslaDestinationShareProps) {
  const [shareHelp, setShareHelp] = useState<'system' | 'maps' | null>(null);
  const query = encodeURIComponent(`${destination.lat},${destination.lng}`);
  const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${query}`;

  const shareDestination = () => {
    if (typeof navigator.share !== 'function') {
      setShareHelp('maps');
      return;
    }

    setShareHelp('system');
    void navigator.share({ url: mapsUrl }).catch(() => setShareHelp('maps'));
  };

  return (
    <>
      <button type="button" className="share-primary-btn" onClick={shareDestination}>
        <TeslaEmblem size={14} /> Tesla 앱 공유
      </button>
      {shareHelp && (
        <div className="tesla-share-help">
          <p>
            {shareHelp === 'system'
              ? '공유 메뉴에서 Tesla를 선택하세요. 전송이 안 되면 Google 지도 앱에서 다시 공유하세요.'
              : 'Google 지도 앱에서 목적지를 열고 공유 메뉴에서 Tesla를 선택하세요.'}
            {hasWaypoints && ' 이 버튼은 경유지를 제외한 도착지만 보냅니다.'}
          </p>
          <a href={mapsUrl} target="_blank" rel="noopener noreferrer">
            Google 지도에서 목적지 열기
          </a>
        </div>
      )}
    </>
  );
}
