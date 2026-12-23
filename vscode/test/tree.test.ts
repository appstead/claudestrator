// The sidebar's task tree: a live update tells VS Code about its row alone, and hover text is built on hover.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import Module from 'module';
import type * as view from '../../core/src/view';

/* eslint-disable @typescript-eslint/no-require-imports */
class TreeItem {
  [k: string]: unknown;
  constructor(public label: string, public collapsibleState?: number) {}
}
class EventEmitter<T> {
  listeners: ((e: T) => void)[] = [];
  event = (fn: (e: T) => void): { dispose(): void } => (this.listeners.push(fn), { dispose() {} });
  fire(e: T): void {
    this.listeners.forEach((fn) => fn(e));
  }
}
class MarkdownString {
  value = '';
  appendMarkdown(s: string): this {
    this.value += s;
    return this;
  }
}
const vscodeStub = {
  TreeItem,
  EventEmitter,
  MarkdownString,
  ThemeIcon: class {},
  ThemeColor: class {},
  FileDecoration: class {},
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  Uri: { from: (parts: object) => parts },
};
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
  return request === 'vscode' ? vscodeStub : load.call(this, request, ...rest);
};
const { TaskTree } = require('../src/tree') as typeof import('../src/tree');
type Node = import('../src/tree').TreeNode;

const card = (taskId: string, extra: Partial<view.Card> = {}): view.Card =>
  ({
    taskId,
    title: `Task ${taskId}`,
    status: { key: 'running', label: 'Running', group: 'running', resumable: false },
    unseen: false,
    group: null,
    checkpoint: null,
    error: null,
    branch: null,
    repos: [],
    progress: { done: 1, total: 3 },
    cost: 0.5,
    updatedAt: new Date().toISOString(),
    live: null,
    ...extra,
  }) as unknown as view.Card;

function treeOf(cards: view.Card[]): { tree: InstanceType<typeof TaskTree>; fired: unknown[] } {
  const tree = new TaskTree({ engine: {}, cards: async () => cards } as never);
  const fired: unknown[] = [];
  tree.onDidChangeTreeData((e) => void fired.push(e));
  return { tree, fired };
}

const rows = (tree: InstanceType<typeof TaskTree>): Node[] => tree.getChildren().flatMap((section) => tree.getChildren(section));

test('a live update fires for its row only, and the row is the same object after a refresh', async () => {
  const { tree, fired } = treeOf([card('A'), card('B')]);
  await tree.refresh();
  const [a, b] = rows(tree);
  fired.length = 0;

  tree.setLive('A', { text: 'Editing x.ts' } as view.Card['live']);
  assert.deepEqual(fired, [a], 'the row of A, not the whole tree');
  assert.notEqual(fired[0], b);

  tree.setLive('A', { text: 'Editing x.ts' } as view.Card['live']);
  assert.equal(fired.length, 1, 'the same line again changes nothing');

  await tree.refresh();
  assert.equal(rows(tree)[0], a, 'the node survives a refresh');
  assert.equal((a as { card: view.Card }).card, (tree.cards[0] as view.Card), 'and holds the new card');
});

test('the tasks not finished are under Active, open; a finished one under its group, folded', async () => {
  const story = { id: 's1', type: 'story', label: 'Tower', jira: 'CP-1559' } as NonNullable<view.Card['group']>;
  const done = { key: 'done', label: 'PRs opened', group: 'done', resumable: false } as unknown as view.Card['status'];
  const { tree } = treeOf([card('A', { group: story }), card('B', { group: story, status: done })]);
  await tree.refresh();
  const sections = tree.getChildren();
  const items = sections.map((s) => tree.getTreeItem(s));
  assert.deepEqual(items.map((i) => i.id), ['section:active', 'section:story:s1']);
  assert.deepEqual(items.map((i) => i.label), ['Active', 'Story CP-1559']);
  assert.notEqual(items[0]!.collapsibleState, items[1]!.collapsibleState);
  const listed = (): string[][] => tree.getChildren().map((s) => tree.getChildren(s).map((n) => (n as { card: view.Card }).card.taskId));
  assert.deepEqual(listed(), [['A'], ['B']]);

  tree.orch = { engine: {}, cards: async () => [card('A', { group: story, status: done }), card('B', { group: story, status: done })] } as never;
  await tree.refresh();
  assert.deepEqual(listed(), [['A', 'B']], 'finished, it moves to its story, and Active goes with its last task');
});

test('a live update for a task the tree does not list fires nothing', async () => {
  const { tree, fired } = treeOf([card('A')]);
  await tree.refresh();
  fired.length = 0;
  tree.setLive('Z', { text: 'x' } as view.Card['live']);
  assert.deepEqual(fired, []);
});

test('hover text is built in resolveTreeItem, not in getTreeItem', async () => {
  const { tree } = treeOf([card('A', { live: { text: 'Reading' } as view.Card['live'] })]);
  await tree.refresh();
  const [section] = tree.getChildren();
  const [row] = tree.getChildren(section);
  for (const node of [section, row] as Node[]) {
    const item = tree.getTreeItem(node);
    assert.equal(item.tooltip, undefined, 'nothing built for the row until it is hovered');
    const resolved = tree.resolveTreeItem(item, node) as unknown as { tooltip: MarkdownString };
    assert.ok(resolved.tooltip.value.length > 0);
  }
  assert.match((tree.resolveTreeItem(tree.getTreeItem(row as Node), row as Node) as unknown as { tooltip: MarkdownString }).tooltip.value, /Task A/);
});

test('a queued task can be stopped from the tree, like a running one, and is not offered a resume', async () => {
  const { tree } = treeOf([card('A', { status: { key: 'queued', label: 'Queued', tone: 'muted', group: 'running', resumable: false } })]);
  await tree.refresh();
  const [row] = rows(tree);
  const item = tree.getTreeItem(row as Node);
  assert.equal(item.contextValue, 'task queued stoppable');
  assert.match(String(item.description), /Queued/);
});
