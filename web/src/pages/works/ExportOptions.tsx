import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  listAlbumTemplates,
  useDeleteAlbumTemplate,
  useImportAlbumTemplate,
  type AlbumTemplateInfo,
} from '../../api/open';
import { useExportPresets } from '../../api/production';
import { Icon } from '../../app/icons';
import { QueryError } from '../../app/errors';
import { ConceptHint } from '../../components/ConceptHint';
import { confirm } from '../../components/confirm';
import { toast, toastError } from '../../components/toast';
import { TitleInput } from '../../components/TitleInput';
import { Field, Select, NumberInput } from '../../components/ui';
import {
  deliveryProfile,
  PROFILES,
  QUALITIES,
  type ExportDraft,
  type Profile,
  type Quality,
} from './presentation';
import { NATIVE_LAYOUTS, nativeLayout, type NativeLayout } from './readingStage';
import type { Format, PresentationDrawerProps } from './exportTypes';
import { AlbumTemplatePicker } from './AlbumTemplatePicker';
import { exportControls } from './edition';
import { newTemplateId, parseTemplateFile, templateCopyTitle } from './templateFile';
import './export-options.css';

export function AlbumExportOptions(
  props: PresentationDrawerProps & {
    format: Format;
    onStudio: () => void;
    onPreview: () => void;
    onOrderSaved: () => void;
  },
) {
  const { t } = useTranslation();
  const { draft: d, onDraft, format } = props;
  const onDraftRef = useRef(onDraft);
  onDraftRef.current = onDraft;
  useEffect(() => {
    if (props.open)
      onDraftRef.current({
        includeSourceData: false,
        ...(d.profile === 'archive' ? { profile: 'auto' } : {}),
      });
  }, [props.open, props.seriesId, props.episodeId]);
  const native = props.look === props.native;
  const rendered = ['html', 'pdf', 'zip'].includes(format);
  const selectedInfo = props.infos.find((x) => x.id === props.look);
  const edition = selectedInfo?.edition;
  const portable = format === 'zip' || format === 'pdf';
  const controls = exportControls(portable ? undefined : selectedInfo);
  const more = controls.theme_color || controls.border || controls.signature || controls.prompts;
  const accent =
    selectedInfo?.options.accent ??
    props.templates.find((x) => x.id === props.look)?.accent ??
    '#8fae8b';
  const theme = d.themeColor || accent;
  const importTpl = useImportAlbumTemplate();
  const deleteTpl = useDeleteAlbumTemplate();
  const [checkingFile, setCheckingFile] = useState(false);
  const managing =
    checkingFile || importTpl.isPending || deleteTpl.isPending || props.loadingTemplates;
  const file = useRef<HTMLInputElement>(null);
  const ensureUnchanged = async (item: AlbumTemplateInfo) => {
    const latest = (await listAlbumTemplates()).find((entry) => entry.id === item.id);
    if (
      !latest?.edition ||
      latest.source !== 'user' ||
      latest.author !== item.author ||
      latest.title !== item.title ||
      JSON.stringify(latest.edition) !== JSON.stringify(item.edition)
    )
      throw new Error(t('exportUi.edition.libraryChanged'));
  };
  const importFile = async (f: File) => {
    if (managing) return;
    setCheckingFile(true);
    try {
      const body = parseTemplateFile(await f.text(), f.name, {
        invalid: t('reader.badTemplate'),
        notTemplate: t('reader.notTemplate'),
        badMeta: t('reader.badTemplateMeta'),
        fromHtml: t('reader.templateFromHtml'),
      });
      let copied = false;
      if (body.edition) {
        const library = await listAlbumTemplates();
        const current = library.find((entry) => entry.id === body.id);
        if (current) {
          if (
            current.source === 'user' &&
            current.edition &&
            current.author.trim() === String(body.author ?? '').trim()
          ) {
            const accepted = await confirm({
              title: t('exportUi.edition.updateTitle', { title: current.title }),
              description: t('exportUi.edition.updateHelp', { next: body.title, id: current.id }),
              confirmLabel: t('exportUi.edition.update'),
              danger: true,
            });
            if (!accepted) return;
            await ensureUnchanged(current);
          } else {
            body.id = newTemplateId();
            body.title = templateCopyTitle(body.title, t);
            copied = true;
          }
        }
      }
      const template = await importTpl.mutateAsync(body);
      props.onLook(template.id);
      toast(
        t(copied ? 'exportUi.edition.importedCopy' : 'reader.imported', { title: template.title }),
      );
    } catch (error) {
      toastError(error);
    } finally {
      setCheckingFile(false);
    }
  };
  const remove = async () => {
    if (!selectedInfo?.edition || selectedInfo.source !== 'user' || managing) return;
    if (
      !(await confirm({
        title: t('reader.studio.deleteTitle', { title: selectedInfo.title }),
        description: t('exportUi.edition.deleteHelp'),
        confirmLabel: t('reader.studio.delete'),
        danger: true,
      }))
    )
      return;
    setCheckingFile(true);
    try {
      await ensureUnchanged(selectedInfo);
      await deleteTpl.mutateAsync(selectedInfo.id);
      props.onLook(props.native);
    } catch (error) {
      toastError(error);
    } finally {
      setCheckingFile(false);
    }
  };
  return (
    <>
      {rendered && props.templateError ? (
        <QueryError error={props.templateError} onRetry={props.retryTemplates} />
      ) : format === 'html' || (portable && props.infos.some((item) => item.edition)) ? (
        <AlbumTemplatePicker
          {...props}
          key={JSON.stringify([props.seriesId, props.episodeId, props.open])}
          portable={portable}
          accent={accent}
        />
      ) : null}
      {format === 'html' ? (
        <>
          <AlbumSourceDataOption
            checked={d.includeSourceData === true}
            onChange={(includeSourceData) => onDraft({ includeSourceData })}
          />
          {controls.initial_view ? (
            <AlbumOpeningView layout={props.layout} onLayout={props.onLayout} />
          ) : null}
        </>
      ) : null}
      {rendered && !(portable && edition) ? (
        <>
          {format !== 'pdf' && controls.captions ? (
            <AlbumCaptionOptions
              draft={d}
              onDraft={onDraft}
              edition={!!edition}
              lettered={props.lettered || !!props.hasEmbeddedCaptions}
            />
          ) : null}
          <AlbumImageProfile
            format={format}
            profile={d.profile}
            onChange={(profile) => onDraft({ profile })}
          />
        </>
      ) : null}
      {format === 'html' && !native && more ? (
        <details className="export-advanced">
          <summary>{t('exportUi.more')}</summary>
          {controls.theme_color || controls.border ? (
            <div className={controls.theme_color && controls.border ? 'export-grid' : undefined}>
              {controls.theme_color ? (
                <Field label={t('reader.themeColor')}>
                  <span className="export-color-row">
                    <input
                      type="color"
                      value={theme}
                      onChange={(e) => onDraft({ themeColor: e.target.value })}
                    />
                    {d.themeColor ? (
                      <button
                        type="button"
                        className="btn ghost sm"
                        onClick={() => onDraft({ themeColor: '' })}
                      >
                        {t('reader.themeReset')}
                      </button>
                    ) : null}
                  </span>
                </Field>
              ) : null}
              {controls.border ? (
                <Field label={t('reader.border')}>
                  <NumberInput
                    value={d.border}
                    min={0}
                    max={8}
                    onChange={(border) =>
                      onDraft({ border: Math.max(0, Math.min(8, border ?? 0)) })
                    }
                  />
                </Field>
              ) : null}
            </div>
          ) : null}
          {controls.signature ? (
            <Field label={t('reader.signature')}>
              <TitleInput value={d.signature} onChange={(signature) => onDraft({ signature })} />
            </Field>
          ) : null}
          {controls.prompts ? (
            <label className="export-check">
              <input
                type="checkbox"
                checked={d.prompts}
                onChange={(e) => onDraft({ prompts: e.target.checked })}
              />
              {t('reader.prompts')}
            </label>
          ) : null}
        </details>
      ) : null}
      {format === 'html' || (portable && edition) ? (
        <details className="export-advanced">
          <summary>{t(edition ? 'exportUi.edition.manage' : 'exportUi.templateTools')}</summary>
          <div className="presentation-tools">
            {!edition ? (
              <button
                type="button"
                className="btn sm"
                disabled={!props.infos.length}
                onClick={() => props.onStudio()}
              >
                <Icon name="edit" sm />
                {t('reader.customize')}
              </button>
            ) : null}
            <button
              type="button"
              className="btn sm"
              disabled={managing}
              onClick={() => file.current?.click()}
            >
              <Icon name="upload" sm />
              {t('reader.importTemplate')}
            </button>
            {edition && selectedInfo.source === 'user' ? (
              <button
                type="button"
                className="btn sm danger"
                disabled={managing}
                onClick={() => void remove()}
              >
                <Icon name="trash" sm />
                {t('reader.studio.delete')}
              </button>
            ) : null}
            <input
              hidden
              type="file"
              ref={file}
              accept=".html,.htm,.json"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void importFile(f);
              }}
            />
          </div>
        </details>
      ) : null}
    </>
  );
}

export function AlbumImageProfile(props: {
  format: Format;
  profile: Profile;
  onChange: (value: Profile) => void;
}) {
  const { t } = useTranslation();
  const { format, onChange } = props;
  const current = deliveryProfile(format, props.profile);
  const pdf = format === 'pdf';
  const choices = PROFILES.filter((value) => deliveryProfile(format, value) === value);
  const label = (value: Profile) => {
    if (pdf) return t(value === 'publish' ? 'exportUi.pdfLight' : 'exportUi.pdfLossless');
    return t(`reader.profiles.${format === 'zip' && value === 'auto' ? 'clean' : value}.label`);
  };
  const help = format === 'zip' && current === 'auto' ? 'clean' : current;
  return (
    <div className="export-profile">
      <div className="concept-hint-field">
        <Field label={t('exportUi.imageProfile')}>
          <Select
            value={current}
            onChange={(value) => onChange(value as Profile)}
            options={choices.map((value) => ({ value, label: label(value) }))}
          />
        </Field>
        {!pdf ? <ConceptHint concept="imageProfiles" /> : null}
      </div>
      {!pdf && help !== 'auto' ? (
        <p className="help" aria-live="polite">
          {format === 'zip' && help === 'archive'
            ? t('exportUi.zipArchive')
            : t(`reader.profiles.${help}.help`)}
        </p>
      ) : null}
    </div>
  );
}

type CaptionOptions = Pick<ExportDraft, 'captions' | 'deduplicateCaptions'>;

export function AlbumOpeningView(props: {
  layout: NativeLayout;
  onLayout: (layout: NativeLayout) => void;
}) {
  const { t } = useTranslation();
  return (
    <Field label={t('reader.initialView')}>
      <Select
        value={props.layout}
        onChange={(value) => props.onLayout(nativeLayout(value))}
        options={NATIVE_LAYOUTS.map((value) => ({
          value,
          label: t(`reader.layouts.${value}`),
        }))}
      />
    </Field>
  );
}

export function AlbumCaptionOptions(props: {
  draft: CaptionOptions;
  onDraft: (patch: Partial<CaptionOptions>) => void;
  edition: boolean;
  lettered: boolean;
}) {
  const { t } = useTranslation();
  const { draft, onDraft, edition, lettered } = props;
  return (
    <div className="export-captions">
      <label className="export-check">
        <input
          type="checkbox"
          checked={draft.captions}
          onChange={(e) => onDraft({ captions: e.target.checked })}
        />
        {t(edition ? 'exportUi.edition.captions' : 'exportUi.captions')}
      </label>
      {!draft.captions && (lettered || edition) ? (
        <p className="help">{t('exportUi.letteringKept')}</p>
      ) : null}
      {draft.captions && (lettered || edition) ? (
        <label className="export-check">
          <input
            type="checkbox"
            checked={draft.deduplicateCaptions}
            onChange={(e) => onDraft({ deduplicateCaptions: e.target.checked })}
          />
          {t('exportUi.deduplicateCaptions')}
        </label>
      ) : null}
    </div>
  );
}

/** Deliberate backup consent; separate from visible prompt/caption display choices. */
export function AlbumSourceDataOption(props: {
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="export-consent">
      <label className="export-check">
        <input
          type="checkbox"
          checked={props.checked}
          onChange={(event) => props.onChange(event.target.checked)}
        />
        {t('exportUi.includeSourceData')}
      </label>
      <p className="help">{t('exportUi.sourceDataWarning')}</p>
      <p className="help">{t('exportUi.sourceDataScope')}</p>
    </div>
  );
}

export function PlatformExportOptions(props: {
  format: Format;
  draft: ExportDraft;
  onDraft: (patch: Partial<ExportDraft>) => void;
}) {
  const { t } = useTranslation();
  const { format, draft: d, onDraft } = props;
  const presets = useExportPresets();
  const slices = format === 'slices';
  const platform = slices || format === 'long';
  const preset = presets.data?.find((p) => p.id === d.preset);
  return (
    <>
      {platform ? (
        <>
          {slices ? (
            <Field label={t('reader.platform.preset')}>
              <Select
                value={d.preset}
                onChange={(preset) => onDraft({ preset })}
                options={(presets.data ?? [])
                  .filter((p) => p.width > 0)
                  .map((p) => ({ value: p.id, label: p.label }))}
              />
            </Field>
          ) : null}
          <Field label={t('reader.platform.quality')}>
            <Select
              value={d.quality}
              onChange={(quality) => onDraft({ quality: quality as Quality })}
              options={(Object.keys(QUALITIES) as Quality[]).map((value) => ({
                value,
                label: t(`reader.platform.qualities.${value}`),
              }))}
            />
          </Field>
          {slices && preset ? (
            <p className="help">
              {t('reader.platform.spec', {
                width: preset.width,
                height: preset.max_height,
                format: d.quality === 'lossless' ? 'PNG' : preset.format,
              })}
            </p>
          ) : null}
          {slices && presets.isError ? (
            <QueryError error={presets.error} onRetry={presets.refetch} />
          ) : null}
        </>
      ) : null}
    </>
  );
}
