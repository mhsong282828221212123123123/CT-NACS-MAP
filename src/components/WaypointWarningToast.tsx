import { FoldBody, FoldButton, useWindowFold } from './WindowFold';
import { useLayoutEffect, useRef } from 'react';
import { TriangleAlert } from 'lucide-react';
import { isMobileDevice } from '../utils/geo';

interface WaypointWarningToastProps {
  stationName: string;
  band: 'yellow' | 'red';
  message: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export function WaypointWarningToast({ stationName, band, message, onCancel, onConfirm }: WaypointWarningToastProps) {
  const windowFold = useWindowFold();
  const dialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previousFocus = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="waypoint-warning-toast"
      data-band={band}
      data-position={isMobileDevice() ? 'bottom' : 'center'}
      role="alertdialog"
      aria-labelledby="waypoint-warning-title"
      aria-describedby="waypoint-warning-message"
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div className="waypoint-warning-content">
        <div className="waypoint-warning-heading">
          <TriangleAlert size={19} aria-hidden="true" />
          <h2 id="waypoint-warning-title">
            {band === 'red' ? '예상 주행거리 초과' : '도착 안전마진 미달'}
          </h2>
          <FoldButton fold={windowFold} title="경유지 추가 경고" />
        </div>
        <FoldBody fold={windowFold}>
          <p id="waypoint-warning-message"><strong>{stationName}</strong><br />{message}</p>
          <div className="waypoint-warning-actions">
            <button type="button" onClick={onCancel}>취소</button>
            <button type="button" onClick={onConfirm}>경유지 추가</button>
          </div>
        </FoldBody>
      </div>
    </dialog>
  );
}
