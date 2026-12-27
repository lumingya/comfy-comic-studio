import { useRef, type HTMLAttributes } from 'react';
import type { Strip } from '../../api/types';

interface InputRun {
  field: EventTarget;
  scope?: string;
  token: symbol;
  initialTick?: number;
  at: number;
}

const TYPING_PAUSE = 1500;

/** Bind edits to the native field which generated the current change event.
 * A slider can emit a final change after pointerup. Start a fresh run on the
 * next press, so a release outside the inspector needs no global listeners. */
export function useInspectorEdits(
  commit: (strip: Strip, token?: symbol, atOrigin?: boolean) => void,
  scope?: string,
) {
  const run = useRef<InputRun | null>(null);
  const active = useRef<{ token: symbol; atOrigin: boolean } | undefined>(undefined);
  const begin = (field: EventTarget) => {
    const initialTick =
      field instanceof HTMLInputElement && field.type === 'range' ? field.valueAsNumber : undefined;
    run.current = { field, scope, token: Symbol(), initialTick, at: performance.now() };
  };
  const inspectorEvents: HTMLAttributes<HTMLElement> = {
    onPointerDownCapture: (e) => begin(e.target),
    onKeyDownCapture: (e) => {
      if (e.repeat || !(e.target instanceof HTMLInputElement)) return;
      if (e.target.type === 'range' || (e.target.type === 'number' && e.key.startsWith('Arrow')))
        begin(e.target);
    },
    onBlurCapture: (e) => {
      // The next slider can receive pointerdown before the old one loses focus.
      if (run.current?.field === e.target) run.current = null;
    },
    onChangeCapture: (e) => {
      const field = e.target;
      active.current = undefined;
      const slider = field instanceof HTMLInputElement && field.type === 'range';
      const typing =
        field instanceof HTMLTextAreaElement ||
        (field instanceof HTMLInputElement && ['text', 'number', 'color'].includes(field.type));
      if (!typing && !slider) return;
      const previous = run.current;
      if (
        !previous ||
        previous.field !== field ||
        previous.scope !== scope ||
        (typing && performance.now() - previous.at > TYPING_PAUSE)
      ) {
        if (!typing || field !== document.activeElement) return;
        begin(field);
      }
      if (run.current) {
        run.current.at = performance.now();
        active.current = {
          token: run.current.token,
          atOrigin: slider && run.current.initialTick === field.valueAsNumber,
        };
      }
    },
    onChange: () => {
      active.current = undefined;
    },
  };

  return {
    inspectorEvents,
    change: (strip: Strip) => commit(strip, active.current?.token, active.current?.atOrigin),
  };
}
