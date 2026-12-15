import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Episode } from '../api/types';
import { AutoSaveGuard, flushDraft, type AutosaveController } from './useAutoDraft';

/** All drafts on an episode share one revision, even when multiple debounce timers fire. */
export class EpisodeDrafts {
  private editors = new Set<AutosaveController>();
  private tail = Promise.resolve();
  private revision: number | null = null;

  register(editor: AutosaveController) {
    this.editors.add(editor);
    return () => {
      this.editors.delete(editor);
    };
  }

  sync(revision: number) {
    if (!this.combined.busy() && (this.revision === null || revision >= this.revision))
      this.revision = revision;
  }

  /** Only our own successful writes can advance the base of a pending local edit. */
  write(base: number, send: (revision: number) => Promise<Episode>): Promise<Episode> {
    const run = this.tail.then(async () => {
      const saved = await send(this.revision ?? base);
      this.revision = saved.revision;
      return saved;
    });
    // The caller handles its error. The next explicit save must still be able to run.
    this.tail = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  readonly combined: AutosaveController = {
    state: 'idle',
    touch: () => {},
    busy: () => [...this.editors].some((draft) => draft.busy()),
    flush: async () => {
      for (const draft of [...this.editors]) await flushDraft(draft);
    },
    discard: () => {
      for (const draft of this.editors) draft.discard();
    },
  };
}

const Drafts = createContext<EpisodeDrafts | null>(null);

/** React Router supports a single blocker. Key this boundary by the episode being edited. */
export function EpisodeDraftBoundary({ children }: { children: ReactNode }) {
  const [drafts] = useState(() => new EpisodeDrafts());
  return (
    <Drafts.Provider value={drafts}>
      <AutoSaveGuard save={drafts.combined} includeSearch />
      {children}
    </Drafts.Provider>
  );
}

export function useEpisodeDrafts() {
  const shared = useContext(Drafts);
  const [local] = useState(() => shared ?? new EpisodeDrafts());
  return shared ?? local;
}

export function EpisodeDraftGuard({ save }: { save: AutosaveController }) {
  const drafts = useContext(Drafts);
  useEffect(() => drafts?.register(save), [drafts, save.flush]);
  return drafts ? null : <AutoSaveGuard save={save} includeSearch />;
}
