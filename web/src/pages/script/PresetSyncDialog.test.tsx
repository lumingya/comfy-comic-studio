import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Outlet, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PresetSyncPreview } from '../../api/presetSync';
import { episode, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { PresetSyncDialog } from './PresetSyncDialog';
import ScriptTab from './ScriptTab';

vi.mock('./PanelEditor', () => ({ PanelEditor: () => null }));
vi.mock('../../extensions/hostSlots', () => ({ useHostSlotMenu: () => ({ items: [] }) }));

const target = {
  album_id: series.id,
  episode_id: episode.id,
  preset_id: 'rain',
  source_series_id: 'workshop',
};
const album = {
  ...series,
  revision: 2,
  preset_sources: [
    { id: 'r1', source_series_id: 'workshop', preset_id: 'rain', title: '雨天' },
    { id: 'r2', source_series_id: 'kit', preset_id: 'sun', title: '晴天' },
  ],
};
const current = { ...episode, revision: 3 };
const preview: PresetSyncPreview = {
  ...target,
  preset_source_ref: 'r1',
  source_revision: 7,
  album_revision: 2,
  episode_revision: 3,
  source_title: '分镜工坊',
  preset_title: '雨天',
  album_title: series.title,
  episode_title: episode.title,
  panel_ids: ['p0', 'p1', 'p2'],
  variables: ['衣服', '画风', '光线'].map((key, index) => ({
    key,
    label: key,
    before: '冻结值',
    after: '新值',
    changed: true,
    applicable_panel_count: index === 2 ? 0 : 2,
    blocked_panel_count: index === 2 ? 3 : 1,
    panels: ['p0', 'p1', 'p2'].map((panel_id, order) => {
      const blocked = index === 2 || index === order;
      const changed = order !== 2;
      return {
        panel_id,
        order,
        title: '雨景' + order,
        applicable: !blocked,
        changed,
        before: !changed ? '新值' : blocked ? '手动值' : '上次同步值',
        after: '新值',
        reason_code: blocked ? 'panel_edit' : null,
      };
    }),
  })),
};
const previewPath = 'POST /api/preset-sync/preview';
const applyPath = 'POST /api/preset-sync/apply';

function mount(initialPanelIds: string[] = ['p0']) {
  const props = { series: album, episode: current, initialPanelIds, onClose: vi.fn() };
  return { props, ...renderWithProviders(<PresetSyncDialog {...props} />) };
}
const applyButton = () => screen.getByRole('button', { name: '应用所选改动' });
const checkbox = (name: string) => screen.getByRole('checkbox', { name });
const selectAll = (name: string) =>
  fireEvent.click(
    within(screen.getByRole('region', { name })).getByRole('button', { name: '全选' }),
  );

afterEach(() => vi.unstubAllGlobals());

describe('selective preset sync', () => {
  it('opens from the script rail using an explicit single selection over the active panel', async () => {
    const calls = mockFetch({ [previewPath]: preview });
    renderWithProviders(
      <Routes>
        <Route element={<Outlet context={{ series: album, episode: current }} />}>
          <Route path="/" element={<ScriptTab />} />
        </Route>
      </Routes>,
      '/?panel=p0',
    );
    fireEvent.click(screen.getByText('第 2 格'), { ctrlKey: true });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '剧本 · 更多' }));
    await user.click(screen.getByRole('menuitem', { name: '同步预设' }));
    await screen.findByText('{画风}');
    expect(checkbox('第 1 幕')).not.toBeChecked();
    expect(checkbox('第 2 幕')).toBeChecked();
    expect(calls.map((call) => call.url)).toEqual(['/api/preset-sync/preview']);
  });

  it('counts changed and editable pairs and applies mixed protection in one reviewed request', async () => {
    const calls = mockFetch({
      [previewPath]: preview,
      [applyPath]: {
        ...preview,
        applied_panel_ids: ['p0', 'p1'],
        applied_variable_keys: ['衣服', '画风'],
      },
    });
    const { props } = mount();
    expect(await screen.findByText('上次同步值')).toBeVisible();
    expect(screen.queryByText('冻结值')).not.toBeInTheDocument();
    expect(checkbox('第 1 幕')).toBeChecked();
    expect(checkbox('第 2 幕')).not.toBeChecked();
    expect(checkbox('衣服')).toBeDisabled();
    expect(checkbox('画风')).not.toBeChecked();
    expect(applyButton()).toBeDisabled();
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual(target);
    selectAll('选择幕');
    selectAll('选择变量');
    expect(screen.getAllByText('保留本幕手动填写的值').length).toBeGreaterThan(0);
    expect(screen.getAllByText('已一致').length).toBeGreaterThan(0);
    expect(checkbox('光线')).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('将更新 2 幕中的 2 个变量值');
    fireEvent.click(applyButton());
    await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce());
    expect(calls).toHaveLength(2);
    expect(calls[1].body).toEqual({
      ...target,
      expected_source_revision: 7,
      expected_album_revision: 2,
      expected_episode_revision: 3,
      panel_ids: ['p0', 'p1'],
      variable_keys: ['衣服', '画风'],
      skip_protected: true,
    });
  });

  it('removes a variable from the request when its last eligible panel is deselected', async () => {
    const calls = mockFetch({
      [previewPath]: preview,
      [applyPath]: { ...preview, applied_panel_ids: ['p1'], applied_variable_keys: ['衣服'] },
    });
    const { props } = mount(['p0', 'p1']);
    await screen.findByText('{衣服}');
    selectAll('选择变量');
    fireEvent.click(checkbox('第 1 幕'));
    expect(checkbox('画风')).toBeDisabled();
    expect(checkbox('画风')).not.toBeChecked();
    expect(screen.getByRole('status')).toHaveTextContent('将更新 1 幕中的 1 个变量值');
    fireEvent.click(applyButton());
    await waitFor(() => expect(props.onClose).toHaveBeenCalled());
    expect(calls[1].body).toMatchObject({ panel_ids: ['p1'], variable_keys: ['衣服'] });
  });

  it('clears the reviewed selection when switching to a different source', async () => {
    const calls = mockFetch({
      [previewPath]: (body: unknown) =>
        (body as typeof target).preset_id === 'rain'
          ? preview
          : {
              ...preview,
              variables: [],
              preset_title: '晴天',
              preset_id: 'sun',
              source_series_id: 'kit',
            },
    });
    mount();
    await screen.findByText('{画风}');
    fireEvent.click(checkbox('画风'));
    expect(applyButton()).toBeEnabled();
    fireEvent.change(screen.getByRole('combobox', { name: '来源预设' }), {
      target: { value: 'r2' },
    });
    expect(await screen.findByText('本话与来源预设一致。')).toBeVisible();
    expect(applyButton()).toBeDisabled();
    expect(calls[1].body).toEqual({ ...target, preset_id: 'sun', source_series_id: 'kit' });
  });

  it('blocks stale revisions and requires another explicit selection after a conflict', async () => {
    let version = 3;
    const calls = mockFetch({
      [previewPath]: () => ({ ...preview, episode_revision: version }),
      [applyPath]: () =>
        new Response(JSON.stringify({ detail: '来源预设已变化，请重新预览' }), { status: 409 }),
    });
    const { props, rerender } = mount();
    await screen.findByText('{画风}');
    fireEvent.click(checkbox('画风'));
    version++;
    rerender(<PresetSyncDialog {...props} episode={{ ...current, revision: version }} />);
    expect(applyButton()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '重新预览' }));
    await screen.findByText('{画风}');
    expect(checkbox('画风')).not.toBeChecked();
    fireEvent.click(checkbox('画风'));
    fireEvent.click(applyButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('来源预设已变化，请重新预览');
    expect(applyButton()).toBeDisabled();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(calls[2].body).toMatchObject({ expected_episode_revision: 4 });
  });
});
