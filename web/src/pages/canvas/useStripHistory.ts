import { useRef, useState } from 'react';
import type { Episode, Strip, Take } from '../../api/types';

const LIMIT = 100;
const same = (a: Strip, b: Strip) => a === b || JSON.stringify(a) === JSON.stringify(b);
interface Timeline {
  past: Strip[];
  present: Strip;
  future: Strip[];
}
interface History extends Timeline {
  saved: Strip;
  baseRevision: number;
  takes: Take[];
}

export interface StripSnapshot {
  strip: Strip;
  baseRevision: number;
}

/** Local undo history and the last acknowledged save are separate: undo can cross a save. */
export function useStripHistory(initial: Strip, revision: number, takes: Take[] = []) {
  const ref = useRef<History>({
    past: [],
    present: initial,
    future: [],
    saved: initial,
    baseRevision: revision,
    takes,
  });
  const [state, setState] = useState(ref.current);
  const group = useRef<{ token: symbol; start: Timeline } | null>(null);
  const update = (next: History) => {
    ref.current = next;
    setState(next);
  };
  return {
    strip: state.present,
    saved: state.saved,
    takes: state.takes,
    baseRevision: state.baseRevision,
    dirty: !same(state.present, state.saved),
    canUndo: state.past.length > 0,
    canRedo: state.future.length > 0,
    current: () => ref.current.present,
    snapshot: (): StripSnapshot => {
      // A save while typing should remain reachable even if the field keeps focus.
      group.current = null;
      return { strip: ref.current.present, baseRevision: ref.current.baseRevision };
    },
    change: (next: Strip, token?: symbol, atOrigin = false) => {
      const h = ref.current;
      // Returning a slider to its initial tick must restore the source as well
      // (automatic crop, unlocked style, or values more precise than the step).
      if (token && atOrigin && group.current?.token === token) next = group.current.start.present;
      if (same(h.present, next)) return;
      if (!token) group.current = null;
      else if (group.current?.token !== token) group.current = { token, start: h };
      const start = group.current?.start ?? h;
      // Returning to the starting value also restores the original redo branch.
      if (group.current && same(start.present, next)) {
        update({ ...h, past: start.past, present: start.present, future: start.future });
        return;
      }
      update({
        ...h,
        past: [...start.past, start.present].slice(-LIMIT),
        present: next,
        future: [],
      });
    },
    undo: () => {
      group.current = null;
      const h = ref.current;
      const prev = h.past.at(-1);
      if (prev)
        update({
          ...h,
          past: h.past.slice(0, -1),
          present: prev,
          future: [h.present, ...h.future],
        });
    },
    redo: () => {
      group.current = null;
      const h = ref.current;
      const next = h.future[0];
      if (next)
        update({ ...h, past: [...h.past, h.present], present: next, future: h.future.slice(1) });
    },
    acknowledge: (snapshot: StripSnapshot, stored: Strip) => {
      const h = ref.current;
      if (h.baseRevision !== snapshot.baseRevision) return;
      const canonical = (s: Strip) => (same(s, snapshot.strip) ? stored : s);
      const reconcile = (line: Timeline) => ({
        past: line.past.map(canonical),
        present: canonical(line.present),
        future: line.future.map(canonical),
      });
      if (group.current) group.current.start = reconcile(group.current.start);
      update({
        ...h,
        ...reconcile(h),
        saved: stored,
        // Both canvas writes CAS this revision and commit exactly one episode update.
        baseRevision: snapshot.baseRevision + 1,
      });
    },
    /** After reconciliation, undo must start at the other editor's latest canvas.
     * Earlier snapshots could silently revert their unrelated edits. */
    acceptReview: (latest: Episode, stored: Strip, revision: number) => {
      const h = ref.current;
      if (revision < h.baseRevision) return;
      group.current = null;
      const previous = latest.strip;
      const past = same(previous, stored)
        ? []
        : same(previous, h.saved) && same(stored, h.present)
          ? h.past
          : [previous];
      update({
        past,
        present: stored,
        future: [],
        saved: stored,
        baseRevision: revision,
        takes: latest.takes,
      });
    },
    receive: (stored: Strip, revision: number, sources = ref.current.takes) => {
      const h = ref.current;
      // Dirty drafts own their baseline. Late props from before an acknowledgement are stale.
      if (!same(h.present, h.saved) || revision < h.baseRevision) return false;
      if (revision === h.baseRevision) return same(h.saved, stored);
      group.current = null;
      if (same(h.saved, stored)) update({ ...h, baseRevision: revision, takes: sources });
      else
        update({
          past: [],
          present: stored,
          future: [],
          saved: stored,
          baseRevision: revision,
          takes: sources,
        });
      return true;
    },
  };
}
