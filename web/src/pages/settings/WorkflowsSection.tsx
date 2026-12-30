import { ResizableSplit } from '../../components/ResizableSplit';
import { Copy, Download, Play, Stethoscope, Trash2, Upload } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  useCopyWorkflow,
  useDeleteWorkflow,
  useDiagnoseWorkflow,
  useImportWorkflow,
  useInstances,
  useWorkflow,
  useWorkflows,
} from '../../api/system';
import type { WorkflowConfig } from '../../api/types';
import { QueryError } from '../../app/errors';
import { confirm } from '../../components/confirm';
import { toast, toastError } from '../../components/toast';
import {
  ActionMenu,
  Empty,
  Field,
  FilePick,
  Loading,
  Modal,
  restoreDialogFocus,
  Select,
} from '../../components/ui';
import { ConfigurationGuard, jsonObject, saveJson, useDiscardChanges } from './ConfigurationParts';
import { WorkflowEditor } from './WorkflowEditor';
import { DiagnosisView, WorkflowImportPreview } from './WorkflowInspection';
import { WorkflowTrial } from './WorkflowTrial';

export function WorkflowsSection() {
  const { t } = useTranslation();
  const workflows = useWorkflows();
  const instances = useInstances();
  const importWf = useImportWorkflow();
  const remove = useDeleteWorkflow();
  const copy = useCopyWorkflow();
  const diagnose = useDiagnoseWorkflow();
  const discard = useDiscardChanges();
  const [selected, setSelected] = useState('');
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const selectedItem = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [dirty, setDirty] = useState(false);
  const [diagnosing, setDiagnosing] = useState(false);
  const [trialOpen, setTrialOpen] = useState(false);
  const [instance, setInstance] = useState('');
  const [diagnosisVariant, setDiagnosisVariant] = useState('');
  const [pendingImport, setPendingImport] = useState<{
    workflow: Record<string, unknown>;
    name: string;
    graph: Record<string, unknown>;
    config?: WorkflowConfig;
    notes: string;
  } | null>(null);
  const list = workflows.data ?? [];
  const query = search.trim().toLowerCase();
  const filtered = list.filter((w) =>
    `${w.name} ${w.checkpoint ?? ''}`.toLowerCase().includes(query),
  );
  const active = list.find((w) => w.id === selected) ?? list[0];
  const outsideFilter = !!query && !!active && !filtered.includes(active);
  const actionContext = outsideFilter ? `${id}-editing ${id}-filtered` : `${id}-editing`;
  const detail = useWorkflow(active?.id);
  const busy = importWf.isPending || copy.isPending || remove.isPending;
  const instanceId =
    instance ||
    instances.data?.instances.find((i) => i.enabled)?.id ||
    instances.data?.instances[0]?.id ||
    '';
  const choose = async (workflowId: string) => {
    const restoreSelection = () => restoreDialogFocus(selectedItem.current ?? searchInput.current);
    if (workflowId === active?.id || !(await discard(dirty, restoreSelection))) return;
    setDirty(false);
    setSelected(workflowId);
  };

  useLayoutEffect(() => {
    // Keep the page still while revealing the selection again after clearing a search.
    if (!results.current) return;
    results.current.scrollTop = query ? 0 : (selectedItem.current?.offsetTop ?? 0);
  }, [query]);

  const clearSearch = () => {
    setSearch('');
    searchInput.current?.focus();
  };

  const onFile = async (file: File) => {
    try {
      const parsed = jsonObject(await file.text());
      const bundled =
        parsed.graph && typeof parsed.graph === 'object' && !Array.isArray(parsed.graph);
      const graph = bundled ? (parsed.graph as Record<string, unknown>) : parsed;
      importWf.reset();
      setPendingImport({
        workflow: parsed,
        name:
          bundled && typeof parsed.name === 'string'
            ? parsed.name
            : file.name.replace(/\.json$/i, ''),
        graph,
        ...(bundled && parsed.config ? { config: parsed.config as WorkflowConfig } : {}),
        notes: bundled && typeof parsed.notes === 'string' ? parsed.notes : '',
      });
    } catch (error) {
      toastError(error);
    }
  };

  return (
    <section className="config-form">
      <ConfigurationGuard dirty={dirty} />
      <div className="config-section-head">
        <div>
          <h2>{t('config.workflow.title')}</h2>
        </div>
        <FilePick accept=".json" disabled={busy || !!pendingImport} onFile={onFile}>
          <Upload size={15} />
          {t('settings.importWorkflow')}
        </FilePick>
      </div>
      {workflows.isError ? (
        <QueryError error={workflows.error} onRetry={workflows.refetch} />
      ) : workflows.isLoading ? (
        <Loading />
      ) : !list.length ? (
        <Empty title={t('config.workflow.empty')}>{t('config.workflow.emptyHint')}</Empty>
      ) : (
        <ResizableSplit
          className="config-split"
          storageKey="workflows"
          label={t('config.workflow.list')}
        >
          <nav className="config-workflow-picker" aria-label={t('config.workflow.list')}>
            <input
              ref={searchInput}
              className="input"
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Escape' || !search || event.nativeEvent.isComposing) return;
                event.preventDefault();
                event.stopPropagation();
                clearSearch();
              }}
              aria-controls={`${id}-results`}
              aria-label={t('config.workflow.search')}
              placeholder={t('config.workflow.searchPlaceholder')}
            />
            <div className="config-workflow-results" id={`${id}-results`} ref={results}>
              {!filtered.length ? (
                <p className="small muted" role="status">
                  {t('config.selector.empty')}
                </p>
              ) : null}
              {filtered.map((w) => (
                <button
                  type="button"
                  key={w.id}
                  ref={active?.id === w.id ? selectedItem : null}
                  className={`config-rail-item ${active?.id === w.id ? 'active' : ''}`}
                  aria-pressed={active?.id === w.id}
                  onClick={() => void choose(w.id)}
                >
                  <strong title={w.name}>
                    {w.source === 'builtin' ? w.name.replace(/\s*（内置）$/, '') || w.name : w.name}
                  </strong>
                  <small>
                    {t('settings.nodes', { count: w.nodes })} ·{' '}
                    {t(`config.workflow.sources.${w.source}`)}
                  </small>
                </button>
              ))}
            </div>
          </nav>
          {active ? (
            <div className="config-editor" role="region" aria-labelledby={`${id}-editing`}>
              <div className="config-toolbar config-workflow-actions">
                <div className="config-workflow-target" aria-live="polite" aria-atomic="true">
                  <h3 id={`${id}-editing`}>
                    {t('config.workflow.editing', { name: active.name })}
                  </h3>
                  {outsideFilter ? (
                    <div className="config-toolbar">
                      <span id={`${id}-filtered`} className="small muted">
                        {t('config.workflow.outsideFilter')}
                      </span>
                      <button type="button" className="btn sm" onClick={clearSearch}>
                        {t('config.workflow.clearFilter')}
                      </button>
                    </div>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="btn sm primary"
                  aria-describedby={actionContext}
                  disabled={dirty || !detail.data || busy}
                  title={dirty ? t('config.workflow.trial.saveFirst') : undefined}
                  onClick={() => setTrialOpen(true)}
                >
                  <Play size={14} />
                  {t('config.workflow.trial.open')}
                </button>
                <button
                  type="button"
                  className="btn sm"
                  aria-describedby={actionContext}
                  disabled={dirty || !detail.data}
                  title={dirty ? t('config.workflow.saveFirst') : undefined}
                  onClick={() => {
                    diagnose.reset();
                    setDiagnosisVariant('');
                    setDiagnosing(true);
                  }}
                >
                  <Stethoscope size={14} />
                  {t('config.workflow.check')}
                </button>
                <ActionMenu
                  actions={[
                    {
                      label: t('common.duplicate'),
                      icon: <Copy size={14} />,
                      disabled: busy || dirty,
                      onSelect: () =>
                        copy.mutate(active.id, {
                          onSuccess: (doc) => {
                            setSelected(doc.id);
                            toast(t('config.workflow.copied'));
                          },
                          onError: toastError,
                        }),
                    },
                    {
                      label: t('config.workflow.export'),
                      icon: <Download size={14} />,
                      disabled: !detail.data || dirty,
                      onSelect: () => {
                        if (!detail.data) return;
                        const { name, graph, config, notes } = detail.data;
                        saveJson(
                          { name, graph, config, notes },
                          `${active.name}.mio-workflow.json`,
                        );
                      },
                    },
                    {
                      label: (
                        <span
                          title={
                            active.source === 'builtin'
                              ? t('config.workflow.builtinHint')
                              : undefined
                          }
                        >
                          {t('config.workflow.delete')}
                        </span>
                      ),
                      icon: <Trash2 size={14} />,
                      danger: true,
                      disabled: active.source === 'builtin' || busy,
                      onSelect: async () => {
                        if (
                          !(await confirm({
                            title: t('config.workflow.deleteTitle', { name: active.name }),
                            description: t('config.workflow.deleteHint'),
                            confirmLabel: t('common.delete'),
                            danger: true,
                          }))
                        )
                          return;
                        remove.mutate(active.id, {
                          onSuccess: () => {
                            setDirty(false);
                            setSelected('');
                          },
                          onError: toastError,
                        });
                      },
                    },
                  ]}
                />
              </div>
              {dirty ? <p className="small muted">{t('config.workflow.trial.saveFirst')}</p> : null}
              <WorkflowEditor key={active.id} id={active.id} onDirty={setDirty} />
            </div>
          ) : null}
        </ResizableSplit>
      )}
      {active ? (
        <WorkflowTrial
          key={active.id}
          workflowId={active.id}
          name={active.name}
          open={trialOpen}
          onOpenChange={setTrialOpen}
          dirty={dirty}
          instances={instances.data?.instances ?? []}
        />
      ) : null}
      {pendingImport ? (
        <WorkflowImportPreview
          workflow={pendingImport.workflow}
          name={pendingImport.name}
          saving={importWf.isPending}
          saveError={importWf.error}
          onClose={() => setPendingImport(null)}
          onSave={async () => {
            if (!(await discard(dirty))) return;
            const { workflow: _workflow, ...body } = pendingImport;
            importWf.mutate(body, {
              onSuccess: (doc) => {
                setDirty(false);
                setSelected(doc.id);
                setPendingImport(null);
                toast(t('settings.imported'));
              },
            });
          }}
        />
      ) : null}
      <Modal
        open={diagnosing}
        onOpenChange={setDiagnosing}
        title={t('config.workflow.checkTitle', { name: active?.name ?? '' })}
        footer={
          <button
            type="button"
            className="btn primary"
            disabled={!instanceId || !detail.data || diagnose.isPending}
            onClick={() =>
              active &&
              diagnose.mutate(
                { id: active.id, instance: instanceId, variant: diagnosisVariant || null },
                { onError: toastError },
              )
            }
          >
            <Stethoscope size={15} />
            {t('config.workflow.check')}
          </button>
        }
      >
        {detail.data?.describe.variants?.length ? (
          <Field label={t('config.workflow.variant')}>
            <Select
              value={diagnosisVariant}
              onChange={(value) => {
                setDiagnosisVariant(value);
                diagnose.reset();
              }}
              options={[
                { value: '', label: t('common.auto') },
                ...detail.data.describe.variants.map((value) => ({ value, label: value })),
              ]}
            />
          </Field>
        ) : null}
        {instances.isError ? (
          <QueryError error={instances.error} onRetry={instances.refetch} />
        ) : instanceId ? (
          <Field label={t('config.workflow.diagnoseInstance')}>
            <Select
              value={instanceId}
              onChange={(value) => {
                setInstance(value);
                diagnose.reset();
              }}
              options={(instances.data?.instances ?? []).map((i) => ({
                value: i.id,
                label: `${i.name} · ${i.base_url}`,
              }))}
            />
          </Field>
        ) : (
          <div className="notice warn">{t('settings.noInstances')}</div>
        )}
        {dirty ? <p className="notice warn">{t('config.workflow.diagnoseSaved')}</p> : null}
        {diagnose.data ? (
          <div className="config-result">
            {diagnose.data.selected_nodes ? (
              <p className="small muted">
                {t('config.workflow.inspection.checkedNodes', {
                  count: diagnose.data.selected_nodes.length,
                })}
              </p>
            ) : null}
            {(diagnose.data.warnings ?? []).map((warning, i) => (
              <p className="notice warn" key={i}>
                {warning}
              </p>
            ))}
            <DiagnosisView d={diagnose.data} />
          </div>
        ) : null}
      </Modal>
    </section>
  );
}
