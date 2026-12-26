import { describe, expect, it, vi } from 'vitest';
import { computeDiff } from '../src/diff';
import { DEFAULT_SETTINGS } from '../src/options';
import { prepareTextRevert } from '../src/revert';
import { DiffStore } from '../src/store';

const enabled = { ...DEFAULT_SETTINGS, ignoreTablePadding: true };
const before = '| café | name |\n| :--- | ---: |\n| A\\|B | one |\n| C | two |\n';
const padded = '| café  | name    |\n| :---- | ------: |\n| A\\|B  | one     |\n| C     | two     |\n';

describe('Markdown table padding', () => {
  it('keeps raw diffs by default and ignores only table padding when enabled', () => {
    expect(computeDiff(before, padded).added).toBe(4);
    expect(computeDiff(before, padded, 3, enabled).changes).toEqual([]);
    expect(computeDiff(before, padded.replace(':----', '----:'), 3, enabled).added).toBe(1);
    expect(computeDiff(before, padded.replace('A\\|B', 'A|B'), 3, enabled).added).toBeGreaterThan(0);
  });

  it('restores the actual changed row without rewriting the surrounding padding', () => {
    const after = padded.replace('one', 'new');
    const diff = computeDiff(before, after, 3, enabled);
    expect(diff.changes).toHaveLength(1);
    const change = diff.changes[0]!;
    expect(change).toMatchObject({ from: 2, to: 3, added: 1, deleted: 1 });
    expect(change.rows.map((row) => row.text)).toEqual(['| A\\|B | one |', '| A\\|B  | new     |']);
    const [edit] = prepareTextRevert(change, after, before, 'stale');
    expect(after.slice(0, edit!.from) + edit!.text + after.slice(edit!.to)).toBe(after.replace('| A\\|B  | new     |', '| A\\|B | one |'));
  });

  it('preserves examples, ordinary pipe text, final newlines and mismatched headers', () => {
    for (const marker of ['```', '> ~~~']) {
      expect(computeDiff(marker + '\n' + before, marker + '\n' + padded, 3, enabled).added).toBe(4);
    }
    expect(computeDiff('a | b', 'a  | b', 3, enabled).added).toBe(1);
    expect(computeDiff('a | b\n---|---|---', 'a  | b\n---|---|---', 3, enabled).added).toBe(1);
    expect(computeDiff(before, padded.trimEnd(), 3, enabled).added).toBe(1);
  });

  it('updates cached notes when toggled without reading Git again', async () => {
    const read = vi.fn(async () => ({ head: 'abc', content: before, isNew: false }));
    const store = new DiffStore(read);
    try {
      await store.refresh('note.md', padded);
      expect(store.get('note.md')).toMatchObject({ diff: { added: 4 } });
      await store.updatePresentation(3, enabled);
      expect(store.get('note.md')).toMatchObject({ diff: { added: 0 } });
      expect(read).toHaveBeenCalledTimes(1);
    } finally { store.dispose(); }
  });
});
