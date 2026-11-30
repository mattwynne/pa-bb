export const taskStatuses = ['todo', 'in_progress', 'done'] as const;
export type TaskStatus = (typeof taskStatuses)[number];

export function taskStatus(marker: string): TaskStatus {
  if (marker === '/') return 'in_progress';
  return marker.trim() === '' ? 'todo' : 'done';
}
