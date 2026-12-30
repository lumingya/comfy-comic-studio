import type { Take } from '../../api/types';

/** Resolve the final choice for each panel before skipping unchanged takes. */
export function planTakeBatch(ids: readonly string[], byId: ReadonlyMap<string, Take>) {
  const last = new Map<string, Take>();
  const reject: Take[] = [];
  const restore: Take[] = [];
  for (const id of ids) {
    const take = byId.get(id);
    if (!take) continue;
    last.set(take.panel_id, take);
    if (take.status === 'rejected') restore.push(take);
    else reject.push(take);
  }
  const adopt = [...last.values()].filter((take) => take.status !== 'adopted');
  return { adopt, reject, restore, repeatedPanel: last.size < reject.length + restore.length };
}
