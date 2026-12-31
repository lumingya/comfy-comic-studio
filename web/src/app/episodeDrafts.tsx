import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../api/client';
import type { Episode } from '../api/types';
import { toastError } from '../components/toast';
import { restoreDialogFocus } from '../components/ui';
import type { DraftFields } from './draftReview';
import { DraftReviewDialog } from './DraftReviewDialog';
import { AutoSaveGuard, flushDraft, type AutosaveController } from './useAutoDraft';

/** All drafts on an episode share one revision, even when multiple debounce timers fire. */
export class EpisodeDrafts {
  private editors = new Map<AutosaveController, () => DraftFields>();
  private tail = Promise.resolve();
  private base: Episode | null = null;
  private resume: (() => void) | null = null;
  conflict = false;

  register(editor: AutosaveController, read: () => DraftFields) {
    this.editors.set(editor, read);
    return () => {
      this.editors.delete(editor);
    };
  }

  sync(episode: Episode) {
    if (!this.combined.busy() && (!this.base || episode.revision >= this.base.revision))
      this.base = episode;
  }

  /** A background refetch must not unmount an unsaved panel when the list changes. */
  editable(episode: Episode) {
    const base = this.base;
    if (
      base &&
      base.id === episode.id &&
      base.revision !== episode.revision &&
      this.combined.busy() &&
      (base.panels.length !== episode.panels.length ||
        base.panels.some(
          (panel, index) =>
            panel.id !== episode.panels[index].id || panel.order !== episode.panels[index].order,
        ))
    )
      return base;
    return episode;
  }

  reviewing = () => this.resume !== null;

  async review() {
    if (this.resume) return;
    this.resume = this.combined.hold();
    try {
      await this.tail;
      if (!this.base) throw new Error('Missing draft source');
      const fields: DraftFields = {};
      for (const [save, read] of this.editors) {
        if (save.busy()) Object.assign(fields, read());
      }
      if (fields.panel && !this.base.panels.some((panel) => panel.id === fields.panel?.id))
        throw new Error('Missing original panel');
      return { base: this.base, fields };
    } catch (error) {
      this.closeReview();
      throw error;
    }
  }

  closeReview(saved?: Episode) {
    if (saved) {
      this.combined.discard();
      this.conflict = false;
      this.base = saved;
    }
    this.resume?.();
    this.resume = null;
  }

  /** Only our own successful writes can advance the base of a pending local edit. */
  write(base: number, send: (revision: number) => Promise<Episode>): Promise<Episode> {
    const run = this.tail.then(async () => {
      try {
        const saved = await send(this.base?.revision ?? base);
        this.base = saved;
        this.conflict = false;
        return saved;
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) this.conflict = true;
        throw error;
      }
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
    busy: () => [...this.editors.keys()].some((draft) => draft.busy()),
    flush: async () => {
      for (const draft of [...this.editors.keys()]) await flushDraft(draft);
    },
    discard: () => {
      for (const draft of this.editors.keys()) draft.discard();
    },
    hold: () => {
      const releases = [...this.editors.keys()].map((draft) => draft.hold());
      return () => releases.forEach((release) => release());
    },
  };
}

const Drafts = createContext<EpisodeDrafts | null>(null);
const OpenReview = createContext<(opener: HTMLButtonElement, returnId: string) => void>(() => {});

type Review = {
  base: Episode;
  fields: DraftFields;
  onCloseAutoFocus: (event: Event) => void;
};

/** React Router supports a single blocker. Key this boundary by the episode being edited. */
export function EpisodeDraftBoundary({ children }: { children: ReactNode }) {
  const [drafts] = useState(() => new EpisodeDrafts());
  const [review, setReview] = useState<Review | null>(null);
  const [generation, setGeneration] = useState(0);
  const open = (opener: HTMLButtonElement, returnId: string) => {
    const href = window.location.href;
    const onCloseAutoFocus = (event: Event) => {
      event.preventDefault();
      if (window.location.href !== href) return;
      // Cancel keeps the button. Accepting a revision remounts its editor instead.
      const target = opener.isConnected ? opener : document.getElementById(returnId);
      restoreDialogFocus(target);
      if (target && document.activeElement === target)
        target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    };
    void drafts
      .review()
      .then((snapshot) => {
        if (snapshot) setReview({ ...snapshot, onCloseAutoFocus });
      })
      .catch(toastError);
  };
  const close = (saved?: Episode) => {
    drafts.closeReview(saved);
    setReview(null);
    if (saved) setGeneration((n) => n + 1);
  };
  return (
    <Drafts.Provider value={drafts}>
      <AutoSaveGuard save={drafts.combined} includeSearch pauseNavigation={drafts.reviewing} />
      <OpenReview.Provider value={open}>
        <Fragment key={generation}>{children}</Fragment>
        {review ? <DraftReviewDialog {...review} onClose={close} /> : null}
      </OpenReview.Provider>
    </Drafts.Provider>
  );
}

export function useEpisodeDrafts() {
  const shared = useContext(Drafts);
  const [local] = useState(() => shared ?? new EpisodeDrafts());
  return shared ?? local;
}

export function EpisodeDraftGuard({
  save,
  read,
  returnId,
}: {
  save: AutosaveController;
  read: () => DraftFields;
  returnId: string;
}) {
  const { t } = useTranslation();
  const drafts = useContext(Drafts);
  const open = useContext(OpenReview);
  const reader = useRef(read);
  reader.current = read;
  useEffect(() => drafts?.register(save, () => reader.current()), [drafts, save.flush]);
  if (!drafts) return <AutoSaveGuard save={save} includeSearch />;
  return drafts.conflict && save.state === 'error' ? (
    <button
      type="button"
      className="btn sm"
      onClick={(event) => open(event.currentTarget, returnId)}
    >
      {t('draftReview.open')}
    </button>
  ) : null;
}
