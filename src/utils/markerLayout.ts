type Box = { left: number; right: number; top: number; bottom: number };


// Edges may touch. Only move badges when their actual bounds overlap.
function overlaps(a: Box, b: Box) {
  return a.left < b.right && a.right > b.left &&
    a.top < b.bottom && a.bottom > b.top;
}

// Search candidate edges. A closest free rectangle touches an obstacle
// or viewport edge on each axis where it differs from the original.
function closestFree(box: Box, placed: Box[], bounds: Box) {
  const width = box.right - box.left;
  const height = box.bottom - box.top;
  const xs = new Set([box.left, bounds.left, bounds.right - width]);
  const ys = new Set([box.top, bounds.top, bounds.bottom - height]);
  for (const other of placed) {
    xs.add(other.left - width).add(other.right);
    ys.add(other.top - height).add(other.bottom);
  }
  const rows = [...ys].sort((a, b) => Math.abs(a - box.top) - Math.abs(b - box.top));
  let best: Box | undefined;
  let distance = Infinity;
  for (const left of xs) {
    if (left < bounds.left || left + width > bounds.right) continue;
    const dx = left - box.left;
    if (dx * dx >= distance) continue;
    for (const top of rows) {
      const d = dx * dx + (top - box.top) ** 2;
      if (d >= distance) break;
      if (top < bounds.top || top + height > bounds.bottom) continue;
      const candidate = { left, top, right: left + width, bottom: top + height };
      if (!placed.some(other => overlaps(candidate, other))) {
        best = candidate;
        distance = d;
        break;
      }
    }
  }
  return best;
}

export function arrangeStationBadges(container: HTMLElement) {
  const view = container.getBoundingClientRect();
  if (!view.width || !view.height) return;
  const placed: Box[] = [];
  const markers = Array.from(container.querySelectorAll<HTMLElement>('[data-station-badge]'))
    .sort((a, b) => Number(b.dataset.priority) - Number(a.dataset.priority) ||
      (a.dataset.stationBadge ?? '').localeCompare(b.dataset.stationBadge ?? ''));

  // Reset together before reading dimensions, including selected scale and recommendation label.
  for (const marker of markers) {
    (marker.firstElementChild as HTMLElement).style.translate = '';
    (marker.lastElementChild as HTMLElement).hidden = true;
  }
  const pending = [];
  for (const marker of markers) {
    const badge = marker.firstElementChild as HTMLElement;
    const rect = badge.getBoundingClientRect();
    if (!rect.width || !overlaps(rect, view)) continue;
    const box = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    for (const label of badge.querySelectorAll('.map-pick-label, .map-new')) {
      const bounds = label.getBoundingClientRect();
      box.left = Math.min(box.left, bounds.left);
      box.top = Math.min(box.top, bounds.top);
      box.right = Math.max(box.right, bounds.right);
      box.bottom = Math.max(box.bottom, bounds.bottom);
    }
    if (!placed.some(other => overlaps(box, other))) {
      placed.push(box);
    } else {
      const line = marker.lastElementChild as HTMLElement;
      const parent = marker.getBoundingClientRect();
      const origin = {
        left: parent.left + parseFloat(line.style.left),
        top: parent.top + parseFloat(line.style.top) + 1,
      };
      pending.push({ line, badge, box, rect, origin });
    }
  }

  const leaders = [];
  for (const { line, badge, box, rect, origin } of pending) {
    const target = closestFree(box, placed, view);
    if (!target) {
      placed.push(box);
      continue;
    }
    placed.push(target);
    const dx = target.left - box.left;
    const dy = target.top - box.top;
    badge.style.translate = `${dx}px ${dy}px`;
    const x = rect.left + rect.width / 2 + dx - origin.left;
    const y = rect.top + rect.height / 2 + dy - origin.top;
    leaders.push({ line, origin, x, y });
  }
  // Leave a gap wherever a leader crosses a badge, regardless of marker z-index.
  for (const { line, origin, x, y } of leaders) {
    const length = Math.hypot(x, y);
    const stops = ['#475569 0px'];
    const intervals = placed.map(b => {
      const tx = [(b.left - origin.left - 2) / (x || 1e-9), (b.right - origin.left + 2) / (x || 1e-9)];
      const ty = [(b.top - origin.top - 2) / (y || 1e-9), (b.bottom - origin.top + 2) / (y || 1e-9)];
      return [Math.max(0, Math.min(...tx), Math.min(...ty)), Math.min(1, Math.max(...tx), Math.max(...ty))];
    }).filter(([start, end]) => end > start).sort((a, b) => a[0] - b[0]);
    for (const [start, end] of intervals) {
      stops.push(`#475569 ${start * length}px`, `transparent ${start * length}px ${end * length}px`, `#475569 ${end * length}px`);
    }
    line.style.background = `linear-gradient(to right, ${stops.join(',')})`;
    line.style.width = `${length}px`;
    line.style.transform = `rotate(${Math.atan2(y, x)}rad)`;
    line.hidden = false;
  }
}
