// Which way a task's steps go on its screen (`claudestrator.taskWay`): `across`, left to right over the page, or
// `down`, top to bottom in a column beside the work.

type TaskWay = 'across' | 'down';
const TASK_WAYS: readonly TaskWay[] = ['across', 'down'];

/** The setting as stored, as one of its values; anything else is the default. */
const taskWay = (v: unknown): TaskWay => TASK_WAYS.find((w) => w === v) ?? 'across';

export type { TaskWay };
export { TASK_WAYS, taskWay };
