import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import App from '../../src/popup/App';
import { LangProvider } from '../../src/popup/i18n';
import '../../src/popup/index.css';
import { setShot, type Shot } from './engine';

const root = createRoot(document.getElementById('root')!);
flushSync(() => root.render(<LangProvider><App /></LangProvider>));

let held: number | null = null;
const dots = () => document.querySelectorAll<SVGCircleElement>('circle.eq-band');
const send = (el: Element, type: string) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1 }));

export interface PopupFrame extends Shot {
  view: string;
  hold: number | null; // which band the pointer is dragging
  sound: { fft: ArrayLike<number> | null; peak: number };
}

(window as any).draw = (ms: number, f: PopupFrame) => {
  flushSync(() => setShot(f));
  const tab = document.querySelector<HTMLElement>(`[data-tab="${f.view}"]`)!;
  if (tab.getAttribute('aria-current') !== 'page') {
    flushSync(() => (document.activeElement as HTMLElement | null)?.blur()); // a real click moves focus to the tab
    flushSync(() => tab.click());
  }
  if (held !== f.hold) {
    if (held !== null) flushSync(() => send(document.querySelector('svg.eq-graph')!, 'pointerup'));
    if (f.hold !== null) flushSync(() => send(dots()[f.hold!], 'pointerdown'));
    held = f.hold;
  }
  flushSync(() => (window as any).tickTo(ms, f.sound));
};
(window as any).ready = true;
