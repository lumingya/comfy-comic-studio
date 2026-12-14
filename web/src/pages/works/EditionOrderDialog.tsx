import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../../api/client';
import type { EditionOrder, useEditionOrder } from '../../api/edition';
import { Modal } from '../../components/ui';
import { toast } from '../../components/toast';
import type { PresentationDrawerProps } from './exportTypes';

export function EditionOrderDialog({
  images,
  order,
  save,
  onClose,
  onSaved,
}: ReturnType<typeof useEditionOrder> & {
  images: NonNullable<PresentationDrawerProps['images']>;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [picked, setPicked] = useState<string>();
  const [draft, setDraft] = useState<EditionOrder>();
  const current = draft ?? order.data;
  const conflict = save.error instanceof ApiError && save.error.status === 409;
  const byId = new Map(images.map((image) => [image.id, image]));
  const visible = current?.panel_ids.filter((id) => byId.has(id)) ?? [];
  const swap = (id: string) => {
    if (!picked) return setPicked(id);
    setPicked(undefined);
    if (picked === id || !current) return;
    // Keep the positions of unillustrated scenes in the complete server permutation.
    const panel_ids = current.panel_ids.map((panel) =>
      panel === picked ? id : panel === id ? picked : panel,
    );
    setDraft({ ...current, panel_ids });
  };
  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('exportUi.edition.reorder')}
      description={t('exportUi.edition.swap')}
      closeDisabled={save.isPending}
      footer={
        <>
          <button type="button" className="btn" disabled={save.isPending} onClick={onClose}>
            {t('common.cancel')}
          </button>
          {conflict || order.isError ? (
            <button
              type="button"
              className="btn primary"
              disabled={order.isFetching}
              onClick={() => {
                save.reset();
                setPicked(undefined);
                setDraft(undefined);
                void order.refetch();
              }}
            >
              {t('exportUi.edition.reload')}
            </button>
          ) : (
            <button
              type="button"
              className="btn primary"
              disabled={!draft || !order.data?.can_reorder || save.isPending || order.isFetching}
              onClick={() =>
                draft &&
                save.mutate(draft, {
                  onSuccess: () => {
                    toast(t('exportUi.edition.saved'));
                    onSaved();
                    onClose();
                  },
                })
              }
            >
              {t('exportUi.edition.save')}
            </button>
          )}
        </>
      }
    >
      {save.error || order.error ? (
        <p role="alert" className="notice error">
          {conflict ? t('exportUi.edition.changed') : (save.error ?? order.error)?.message}
        </p>
      ) : null}
      <div className="edition-order-grid">
        {visible.map((id, index) => {
          const image = byId.get(id)!;
          return (
            <button
              key={id}
              type="button"
              aria-pressed={picked === id}
              aria-label={t('exportUi.edition.position', {
                position: index + 1,
                number: image.number,
              })}
              disabled={conflict || save.isPending || order.isFetching || !order.data?.can_reorder}
              onClick={() => swap(id)}
            >
              <img src={image.thumb} alt="" loading="lazy" />
              <span>{String(index + 1).padStart(2, '0')}</span>
            </button>
          );
        })}
      </div>
    </Modal>
  );
}
