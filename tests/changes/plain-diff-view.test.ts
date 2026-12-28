// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App, WorkspaceLeaf } from 'obsidian';
import type { ChangesController } from '../../src/changes/controller';
import type { DiffComputation } from '../../src/background-diff';
import { PlainDiffView } from '../../src/changes/plain-diff-view';
import type { ChangeSet, ChangedFile, ChangesState } from '../../src/changes/types';
import { DEFAULT_SETTINGS } from '../../src/options';
import { installObsidianDom } from '../helpers/obsidian-dom';

installObsidianDom(document);

function changed(path: string, status: ChangedFile['status'], extra: Partial<ChangedFile> = {}): ChangedFile {
  return { path, status, binary: false, added: 1, deleted: 1, ...extra };
}
function readySet(files: ChangedFile[]): ChangeSet {
  return { files, added: 1, deleted: 1, head: 'abc', updatedAt: 1 };
}

function makeView(file: ChangedFile, options: {
  calculate?: DiffComputation;
  head?: Buffer | null;
  headSize?: number;
  content?: string | Buffer;
  size?: number;
  missing?: boolean;
  state?: ChangesState;
} = {}) {
  const state: ChangesState = options.state ?? { status: 'ready', set: readySet([file]) };
  const headBlob = vi.fn(async () => options.head ?? null);
  const headSize = vi.fn(async () => options.headSize ?? options.head?.length ?? null);
  const controller = {
    getState: () => state,
    subscribe: () => () => {},
    headBlob, headSize,
  } as unknown as ChangesController;
  const target = options.missing ? null : { path: file.path, stat: { mtime: 1, size: options.size ?? Buffer.byteLength(options.content ?? '') } };
  const app = {
    vault: { getFileByPath: () => target, readBinary: async () => new Uint8Array(Buffer.from(options.content ?? '')).buffer },
  } as unknown as App;
  const settings = { ...DEFAULT_SETTINGS };
  const view = new PlainDiffView({} as WorkspaceLeaf, { controller, app, settings: () => settings, calculate: options.calculate });
  document.body.append(view.contentEl);
  return { view, settings, headBlob, headSize, target };
}

let view: PlainDiffView | undefined;
afterEach(() => { view?.unload(); view = undefined; document.body.replaceChildren(); });

describe('plain diff view', () => {
  it('renders a unified text diff with the header and counts', async () => {
    const file = changed('notes/a.md', 'M', { added: 1, deleted: 1 });
    const setup = makeView(file, { head: Buffer.from('one\ntwo\n'), content: 'one\nchanged\n' });
    view = setup.view;
    await view.onOpen();
    await view.setPath('notes/a.md');

    expect(view.contentEl.querySelector('.unc-plain-name')?.textContent).toBe('a.md');
    expect(view.contentEl.querySelector('.unc-plain-folder')?.textContent).toBe('notes');
    expect(view.contentEl.querySelector('.unc-plain-counts')?.textContent).toBe('+1 −1');
    expect(view.contentEl.querySelector('.unc-badge-m')?.textContent).toBe('M');
    expect(view.contentEl.querySelectorAll('.unc-diff-deleted')).toHaveLength(1);
    expect(view.contentEl.querySelectorAll('.unc-diff-added')).toHaveLength(1);
    expect(view.contentEl.querySelector('.unc-diff-deleted .unc-diff-text')?.textContent).toBe('two');
    expect(view.contentEl.querySelector('.unc-diff-added .unc-diff-text')?.textContent).toBe('changed');
    expect(view.getState().path).toBe('notes/a.md');
  });

  it('renders every line as deleted for a removed file', async () => {
    const file = changed('gone.md', 'D', { added: 0, deleted: 2 });
    const setup = makeView(file, { head: Buffer.from('one\ntwo\n'), missing: true });
    view = setup.view;
    await view.onOpen();
    await view.setPath('gone.md');
    expect(view.contentEl.querySelectorAll('.unc-diff-deleted')).toHaveLength(2);
    expect(view.contentEl.querySelectorAll('.unc-diff-added')).toHaveLength(0);
  });

  it('uses the original HEAD path for a renamed file', async () => {
    const setup = makeView(changed('a.txt', 'R', { oldPath: 'folder/b.txt' }), {
      head: Buffer.from('same\nbefore'), content: 'same\nafter',
    });
    view = setup.view;
    await view.setPath('a.txt');
    expect(setup.headBlob).toHaveBeenCalledWith('folder/b.txt', expect.any(AbortSignal));
    expect(view.contentEl.querySelector('.unc-plain-folder')?.textContent).toBe('folder/b.txt → a.txt');
    expect(view.contentEl.querySelectorAll('.unc-diff-deleted')).toHaveLength(1);
  });

  it('never checks out the binary payload just to compare sizes', async () => {
    const setup = makeView(changed('new.pdf', 'R', { oldPath: 'old.pdf' }), {
      headSize: 40 * 1024 * 1024, size: 50 * 1024 * 1024,
    });
    view = setup.view;
    await view.setPath('new.pdf');
    expect(setup.headBlob).not.toHaveBeenCalled();
    expect(setup.headSize).toHaveBeenCalledWith('old.pdf');
    expect(view.contentEl.querySelector('.unc-plain-sizes')?.textContent).toBe('HEAD 40.0 MiB → current 50.0 MiB');
  });

  it('keeps the same DOM on unrelated refreshes and restores scroll after target changes', async () => {
    const setup = makeView(changed('a.txt', 'M'), { content: 'updated' });
    view = setup.view;
    await view.setPath('a.txt');
    const body = view.contentEl.querySelector('.unc-plain-body')!;
    body.scrollTop = 42;
    body.scrollLeft = 9;
    await view.setPath('a.txt');
    expect(view.contentEl.querySelector('.unc-plain-body')).toBe(body);
    expect(setup.headBlob).toHaveBeenCalledTimes(1);
    setup.target!.stat.mtime++;
    await view.setPath('a.txt');
    expect(setup.headBlob).toHaveBeenCalledTimes(2);
    expect(view.contentEl.querySelector('.unc-plain-body')).toMatchObject({ scrollTop: 42, scrollLeft: 9 });
  });

  it('cancels stale background calculations and skips inline work for plain text', async () => {
    let active: AbortSignal | undefined;
    const calculate: DiffComputation = (_before, _after, _context, _limits, signal, refine) => {
      expect(refine).toBe(false);
      active = signal;
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Cancelled'))));
    };
    const setup = makeView(changed('a.txt', 'M'), { calculate, content: 'updated' });
    view = setup.view;
    const first = view.setPath('a.txt');
    await vi.waitFor(() => expect(active).toBeDefined());
    await view.setPath(undefined);
    await first;
    expect(active?.aborted).toBe(true);
    expect(view.contentEl.textContent).toBe('No file selected');
  });

  it('retries failed reads and ignores late results after unloading', async () => {
    const setup = makeView(changed('a.txt', 'M'));
    setup.headBlob.mockRejectedValueOnce(new Error('Busy'));
    view = setup.view;
    await view.onOpen();
    await view.setPath('a.txt');
    expect(view.contentEl.textContent).toContain('Busy');
    setup.headBlob.mockResolvedValueOnce(Buffer.from('before'));
    const next = view.setPath('a.txt');
    view.unload();
    await next;
    expect(setup.headBlob).toHaveBeenCalledTimes(2);
    expect(view.contentEl.textContent).not.toContain('Busy');
    expect(view.contentEl.textContent).not.toContain('before');
  });

  it.each(['head', 'content'] as const)('warns about invalid UTF-8 in %s', async (side) => {
    const setup = makeView(changed('a.txt', 'M'), { [side]: Buffer.from([0xe9]) });
    view = setup.view;
    await view.setPath('a.txt');
    expect(view.contentEl.textContent).toContain('Unsupported text encoding');
    expect(view.contentEl.querySelector('.unc-diff-rows')).toBeNull();
  });

  it('reports binary files with both sizes', async () => {
    const file = changed('image.png', 'M', { binary: true, added: 0, deleted: 0 });
    const setup = makeView(file, { head: Buffer.from([0, 1, 2]), size: 6 });
    view = setup.view;
    await view.onOpen();
    await view.setPath('image.png');
    expect(view.contentEl.querySelector('.unc-plain-notice')?.textContent).toBe('Binary file changed');
    expect(view.contentEl.querySelector('.unc-plain-sizes')?.textContent).toBe('HEAD 3 B → current 6 B');
  });

  it('reports a deleted binary file and an added binary file', async () => {
    const deleted = changed('image.png', 'D', { binary: true, added: 0, deleted: 0 });
    const deletedSetup = makeView(deleted, { head: Buffer.from([1, 2, 3, 4]), missing: true });
    view = deletedSetup.view;
    await view.onOpen();
    await view.setPath('image.png');
    expect(view.contentEl.querySelector('.unc-plain-notice')?.textContent).toBe('Binary file deleted');
    expect(view.contentEl.querySelector('.unc-plain-sizes')?.textContent).toBe('HEAD 4 B');
    view.unload();

    const added = changed('new.png', 'U', { binary: true, added: 0, deleted: 0 });
    const addedSetup = makeView(added, { head: null, size: 5 });
    view = addedSetup.view;
    await view.onOpen();
    await view.setPath('new.png');
    expect(view.contentEl.querySelector('.unc-plain-notice')?.textContent).toBe('Binary file added');
    expect(view.contentEl.querySelector('.unc-plain-sizes')?.textContent).toBe('Current 5 B');
  });

  it('reports binary content that Git lists as text', async () => {
    const file = changed('photo.png', 'M');
    const setup = makeView(file, { head: Buffer.concat([Buffer.from([1, 0]), Buffer.alloc(2 * 1024 * 1024, 1)]), size: 2 * 1024 * 1024 });
    setup.settings.maxFileMiB = 1;
    view = setup.view;
    await view.onOpen();
    await view.setPath('photo.png');
    expect(view.contentEl.querySelector('.unc-plain-notice')?.textContent).toBe('Binary file changed');
    expect(view.contentEl.querySelector('.unc-plain-sizes')?.textContent).toBe('HEAD 2.0 MiB → current 2.0 MiB');
    view.unload();

    const staged = changed('new.png', 'A');
    view = makeView(staged, { head: null, content: 'a\0b' }).view;
    await view.onOpen();
    await view.setPath('new.png');
    expect(view.contentEl.querySelector('.unc-plain-notice')?.textContent).toBe('Binary file added');
    expect(view.contentEl.querySelector('.unc-plain-sizes')?.textContent).toBe('Current 3 B');
  });

  it('shows a size notice instead of computing an oversized diff', async () => {
    const file = changed('big.txt', 'M');
    const setup = makeView(file, { head: null, content: 'small', size: 2 * 1024 * 1024 });
    setup.settings.maxFileMiB = 1;
    view = setup.view;
    await view.onOpen();
    await view.setPath('big.txt');
    expect(view.contentEl.querySelector('.unc-plain-notice')?.textContent).toBe('File is too large to diff');
    expect(view.contentEl.querySelector('.unc-plain-sizes')?.textContent).toBe('HEAD 0 B → current 2.0 MiB');
  });

  it('shows that a file is no longer changed', async () => {
    const file = changed('note.md', 'M');
    const setup = makeView(file, { state: { status: 'ready', set: readySet([]) } });
    view = setup.view;
    await view.onOpen();
    await view.setPath('note.md');
    expect(view.contentEl.querySelector('.unc-empty')?.textContent).toBe('No longer changed');
  });

  it('asks for a file when no state path is present', async () => {
    const file = changed('note.md', 'M');
    const setup = makeView(file);
    view = setup.view;
    await view.onOpen();
    expect(view.contentEl.querySelector('.unc-state')?.textContent).toBe('No file selected');
    await view.setState({ path: 'note.md' }, {} as never);
    expect(view.contentEl.querySelector('.unc-plain-name')?.textContent).toBe('note.md');
  });
});
