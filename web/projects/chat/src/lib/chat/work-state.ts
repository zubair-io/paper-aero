import type { Worker } from '../core/types';

/** What a worker is doing, in a few words. */
export function describeState(worker: Worker): string {
  const { state, doing, parts, error } = worker;
  switch (state) {
    case 'done':
      return `Done · ${countWords(worker).toLocaleString()} words${parts.length > 1 ? ` in ${parts.length} parts` : ''}`;
    case 'needs_you':
      return worker.approval ? 'Waiting for your yes' : 'Waiting for your answer';
    case 'failed':
      return error ?? 'Failed';
    case 'stopped':
      return 'Stopped';
    default:
      return doing;
  }
}

/** "Three tasks need you" */
export function countNeeding(count: number): string {
  const words = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
  return `${words[count] ?? count} ${count === 1 ? 'task needs' : 'tasks need'} you`;
}

export function countWords({ parts }: Worker): number {
  return parts.reduce((sum, { text }) => sum + (text.match(/\S+/g)?.length ?? 0), 0);
}
