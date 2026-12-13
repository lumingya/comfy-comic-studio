import type { Task } from './assemblyTasks';

export function chapterReaderPath(albumId: string, episodeId: string) {
  return `/gallery/${encodeURIComponent(albumId)}?${new URLSearchParams({ ep: episodeId })}`;
}

export function taskReaderPath({ album, episode, adopted }: Task) {
  if (!episode || !adopted.size) return null;
  return chapterReaderPath(album.id, episode.id);
}

/** The clone API always copies the first live episode, even when its order is no longer zero. */
export function cloneRestriction(tasks: Task[], expected = 1) {
  if (!tasks.length || tasks.length !== expected || tasks.some((t) => !t.ready || !t.episode))
    return 'ws.queue.cloneUnavailable';
  for (const task of tasks) {
    const first = task.chapters?.[0]?.episode;
    if (!first && task.album.episode_count !== 1) return 'ws.queue.cloneUnavailable';
    if (first && first.id !== task.episode?.id) return 'ws.queue.cloneFirstOnly';
  }
  return null;
}
