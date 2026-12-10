import { useLayoutEffect, useRef, useState, type ReactElement } from 'react';

/** Retain the last visible element until its exit finishes, including its content. */
export function Presence({ children, fold = false }: {
  children: ReactElement | false | null | undefined | '' | 0;
  fold?: boolean;
}) {
  const visible = Boolean(children);
  const initiallyExpanded = useRef(visible && fold);
  const host = useRef<HTMLDivElement>(null);
  const last = useRef<ReactElement | null>(null);
  const running = useRef<Animation | null>(null);
  const [retained, setRetained] = useState(visible);

  useLayoutEffect(() => {
    if (children) last.current = children;
  }, [children]);

  useLayoutEffect(() => {
    if (!visible) initiallyExpanded.current = false;
    // An already-expanded child must have its natural size when its parent opens.
    if (initiallyExpanded.current) return;
    const element = host.current?.firstElementChild;
    if (!(element instanceof HTMLElement)) return;
    const previous = running.current;
    const style = getComputedStyle(element);
    const opacity = previous ? style.opacity : visible ? '0' : '1';
    const measureFold = () => ({
      height: element.getBoundingClientRect().height + 'px',
      paddingTop: style.paddingTop,
      paddingBottom: style.paddingBottom,
      marginTop: style.marginTop,
      marginBottom: style.marginBottom,
    });
    const currentSize = fold ? measureFold() : null;
    previous?.cancel();
    running.current = null;
    element.inert = !visible;
    setRetained(visible || !!last.current);
    const finish = () => {
      if (!visible) {
        last.current = null;
        setRetained(false);
      }
    };
    if (matchMedia('(prefers-reduced-motion: reduce)').matches || !element.animate) {
      finish();
      return;
    }

    let frames: Keyframe[] = [{ opacity }, { opacity: visible ? 1 : 0 }];
    if (currentSize) {
      const closed = { height: '0px', paddingTop: '0px', paddingBottom: '0px', marginTop: '0px', marginBottom: '0px' };
      frames = [
        { ...(previous || !visible ? currentSize : closed), overflow: 'hidden' },
        { ...(visible ? measureFold() : closed), overflow: 'hidden' },
      ];
    }
    const animation = element.animate(frames, { duration: fold ? 200 : 100, easing: 'ease-in-out', fill: 'both' });
    running.current = animation;
    animation.onfinish = () => {
      if (running.current !== animation) return;
      if (!visible) {
        // Keep the final frame applied until React commits the removal.
        finish();
        return;
      }
      animation.cancel();
      running.current = null;
    };
  }, [visible, fold]);

  useLayoutEffect(() => {
    if (!host.current) {
      running.current?.cancel();
      running.current = null;
    }
  }, [retained]);

  useLayoutEffect(() => () => running.current?.cancel(), []);
  const content = children || (retained ? last.current : null);
  return content ? <div ref={host} style={{ display: 'contents' }}>{content}</div> : null;
}
