import { useId, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';

export function useWindowFold() {
  const [folded, setFolded] = useState(false);
  return { folded, setFolded, id: useId() };
}

type Fold = ReturnType<typeof useWindowFold>;

export function FoldButton({ fold, title }: { fold: Fold; title: string }) {
  const Icon = fold.folded ? ChevronDown : ChevronUp;
  const action = fold.folded ? '펼치기' : '접기';
  return <button type="button" className="route-header-chip window-fold-button"
    aria-label={`${title} ${action}`} aria-expanded={!fold.folded} aria-controls={fold.id}
    onClick={() => fold.setFolded(!fold.folded)}>
    <Icon size={13} aria-hidden="true" />{action}
  </button>;
}

export function FoldBody({ fold, children }: { fold: Fold; children: ReactNode }) {
  return <div id={fold.id} className="window-fold-body" data-folded={fold.folded} inert={fold.folded}>
    <div className="window-fold-clip">{children}</div>
  </div>;
}
